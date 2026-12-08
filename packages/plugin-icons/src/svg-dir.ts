// A folder of `.svg` files read as an icon set, each file an icon named after it, the way Iconify's importDirectory does.

import type { IconifyIcon, IconSet } from './types'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

const SVG_RE = /<svg\b((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*)<\/svg\s*>/i
const ATTR_RE = /([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g
const TAG_RE = /<[a-z][\w:-]*(?:[^>"']|"[^"]*"|'[^']*')*>/gi
const TAG_ATTR_RE = /([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g
const COMMENT_RE = /<!--[\s\S]*?-->/g
const NUMBER_RE = /^\s*(-?[\d.]+)(?:px)?\s*$/
const BOX_SEPARATOR_RE = /[\s,]+/
// Root attributes that paint the glyph, kept on a group around it when the file drops its <svg> element.
const PAINT_ATTR_RE = /^(?:fill|stroke|color|opacity|clip-rule|fill-.+|stroke-.+)$/

export interface SvgDirSet {
  set: IconSet
  /** Why a file is not an icon (malformed or unsafe), keyed by the icon name it would have. */
  problems: Map<string, string>
}

const TAG_NAME_RE = /^<([a-z][\w:-]*)/i
const EVENT_ATTR_RE = /^on[a-z]+$/i
const HTML_ENTITY_RE = /&(?:#x([0-9a-f]+);?|#(\d+);?|([a-z]+);)/gi
const JAVASCRIPT_URL_RE = /(?:^|;|url\(['"]?)javascript:/i
const VBSCRIPT_URL_RE = /(?:^|;|url\(['"]?)vbscript:/i
const DATA_HTML_URL_RE = /(?:^|;|url\(['"]?)data:text\/html/i
const EXTERNAL_URL_RE = /(?:^|;)(?:https?:)?\/\//i
const EXTERNAL_URL_FUNC_RE = /url\(['"]?(?:https?:)?\/\//i
const URL_REF_RE = /url\(\s*(['"]?)#([^)'"\s]+)\1\s*\)/gi
const NAMED_ENTITIES: Record<string, string> = {
  colon: ':',
  sol: '/',
  lpar: '(',
  rpar: ')',
  tab: '\t',
  newline: '\n',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: '\'',
}

function attributes(source: string): Map<string, string> {
  const found = new Map<string, string>()
  for (const [, name, double, single] of source.matchAll(ATTR_RE))
    found.set(name!.toLowerCase(), double ?? single ?? '')
  return found
}

function number(value: string | undefined): number | undefined {
  const match = value === undefined ? null : NUMBER_RE.exec(value)
  return match === null ? undefined : Number(match[1])
}

function decodeHtmlEntities(value: string): string {
  return value.replace(HTML_ENTITY_RE, (full, hex?: string, dec?: string, named?: string) => {
    if (hex !== undefined || dec !== undefined) {
      const code = hex !== undefined ? Number.parseInt(hex, 16) : Number.parseInt(dec!, 10)
      return Number.isFinite(code) && code >= 0 && code <= 0x10FFFF ? String.fromCodePoint(code) : ''
    }
    return NAMED_ENTITIES[named!.toLowerCase()] ?? full
  })
}

function stripAsciiControlAndSpace(value: string): string {
  let out = ''
  for (let i = 0; i < value.length; i++) {
    if (value.charCodeAt(i) > 0x20)
      out += value[i]
  }
  return out
}

function urlHazard(attrName: string, rawValue: string): string | undefined {
  const normalized = stripAsciiControlAndSpace(decodeHtmlEntities(rawValue))
  if (JAVASCRIPT_URL_RE.test(normalized))
    return 'a javascript: URL'
  if (VBSCRIPT_URL_RE.test(normalized))
    return 'a vbscript: URL'
  if (DATA_HTML_URL_RE.test(normalized))
    return 'a data:text/html URL'
  if (attrName === 'xmlns' || attrName.startsWith('xmlns:'))
    return undefined
  if ((attrName === 'href' || attrName === 'xlink:href' || attrName === 'src') && EXTERNAL_URL_RE.test(normalized))
    return 'an external URL'
  if (EXTERNAL_URL_FUNC_RE.test(normalized))
    return 'an external URL'
  return undefined
}

/** What an SVG file's source holds that runs script or breaks strict CSP once inlined, undefined when it holds none. */
export function svgHazard(source: string): string | undefined {
  const text = source.replace(COMMENT_RE, '')
  for (const [tag] of text.matchAll(TAG_RE)) {
    const tagName = TAG_NAME_RE.exec(tag)?.[1]?.toLowerCase()
    if (tagName === 'script')
      return 'a <script> element'
    if (tagName === 'style')
      return 'a <style> element'
    if (tagName === 'foreignobject')
      return 'a <foreignObject> element'
    // Attributes are read whole, so `on…=` text inside a quoted value is not taken for a handler.
    const inner = tag.endsWith('/>') ? tag.slice(1, -2) : tag.slice(1, -1)
    for (const [, name, double, single, unquoted] of inner.matchAll(TAG_ATTR_RE)) {
      if (EVENT_ATTR_RE.test(name!))
        return 'an on* event attribute'
      const value = double ?? single ?? unquoted ?? ''
      const attrName = name!.toLowerCase()
      // An iframe's srcdoc is a whole HTML page once its entities are decoded.
      const hazard = attrName === 'srcdoc' ? svgHazard(decodeHtmlEntities(value)) : urlHazard(attrName, value)
      if (hazard !== undefined)
        return hazard
    }
  }
  return undefined
}

function scopeAttrValue(name: string, value: string, ids: ReadonlySet<string>, prefix: string): string | undefined {
  const lower = name.toLowerCase()
  if (lower === 'id')
    return ids.has(value) ? `${prefix}${value}` : undefined
  if ((lower === 'href' || lower === 'xlink:href') && value.startsWith('#')) {
    const ref = value.slice(1)
    return ids.has(ref) ? `#${prefix}${ref}` : undefined
  }
  if (lower === 'aria-labelledby' || lower === 'aria-describedby') {
    let changed = false
    const next = value.replace(/\S+/g, (tok) => {
      if (!ids.has(tok))
        return tok
      changed = true
      return `${prefix}${tok}`
    })
    return changed ? next : undefined
  }
  if (!value.toLowerCase().includes('url('))
    return undefined
  let changed = false
  const next = value.replace(URL_REF_RE, (full, quote: string, ref: string) => {
    if (!ids.has(ref))
      return full
    changed = true
    return `url(${quote}#${prefix}${ref}${quote})`
  })
  return changed ? next : undefined
}

function scopeSvgIds(body: string, scopeKey: string): string {
  const ids = new Set<string>()
  for (const [tag] of body.matchAll(TAG_RE)) {
    const inner = tag.endsWith('/>') ? tag.slice(1, -2) : tag.slice(1, -1)
    for (const [, name, double, single, unquoted] of inner.matchAll(TAG_ATTR_RE)) {
      if (name!.toLowerCase() === 'id') {
        const val = double ?? single ?? unquoted ?? ''
        if (val !== '')
          ids.add(val)
      }
    }
  }
  if (ids.size === 0)
    return body

  const prefix = `i-${Bun.hash(scopeKey).toString(36).slice(0, 8)}-`
  return body.replace(TAG_RE, (tag) => {
    const selfClosing = tag.endsWith('/>')
    const inner = selfClosing ? tag.slice(1, -2) : tag.slice(1, -1)
    const nextInner = inner.replace(TAG_ATTR_RE, (full, name: string, double?: string, single?: string, unquoted?: string) => {
      const value = double ?? single ?? unquoted ?? ''
      const scoped = scopeAttrValue(name, value, ids, prefix)
      if (scoped === undefined)
        return full
      if (double !== undefined)
        return `${name}="${scoped}"`
      if (single !== undefined)
        return `${name}='${scoped}'`
      return `${name}=${scoped}`
    })
    return selfClosing ? `<${nextInner}/>` : `<${nextInner}>`
  })
}

function escapeAttr(value: string): string {
  return value.replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

function hazardProblem(hazard: string): string {
  if (hazard === 'a <style> element')
    return 'holds a <style> element, which breaks Prunelle\'s strict CSP: inline its fill/stroke attributes on the shapes instead'
  return `holds ${hazard}, which is not allowed in inlined icons: remove it from the file`
}

/** The icon drawn by an SVG file's source, or why it cannot be one. */
export function svgIcon(source: string, scopeKey?: string): IconifyIcon | string {
  const clean = source.replace(COMMENT_RE, '')
  const svg = SVG_RE.exec(clean)
  if (svg === null)
    return 'holds no <svg> element'
  const hazard = svgHazard(clean)
  if (hazard !== undefined)
    return hazardProblem(hazard)
  const attrs = attributes(svg[1]!)
  const box = attrs.get('viewbox')?.trim().split(BOX_SEPARATOR_RE).map(Number)
  const [left, top, width, height] = box?.length === 4 && box.every(Number.isFinite) ? box : [0, 0, number(attrs.get('width')), number(attrs.get('height'))]
  if (width === undefined || height === undefined || width <= 0 || height <= 0)
    return 'has no viewBox, nor a width and height, to size it: add viewBox="0 0 <width> <height>" to its <svg>'

  const paint = [...attrs].filter(([name]) => PAINT_ATTR_RE.test(name)).map(([name, value]) => ` ${name}="${escapeAttr(value)}"`).join('')
  const rawBody = svg[2]!.trim()
  const wrapped = paint === '' ? rawBody : `<g${paint}>${rawBody}</g>`
  const body = scopeSvgIds(wrapped, scopeKey ?? wrapped)
  return { body, left: left!, top: top!, width, height }
}

/** The icons of the `.svg` files directly in `dir`, undefined when the folder does not exist. */
export async function readSvgDir(prefix: string, dir: string): Promise<SvgDirSet | undefined> {
  if (!existsSync(dir))
    return undefined
  const set: IconSet = { prefix, icons: {} }
  const problems = new Map<string, string>()
  for (const file of new Bun.Glob('*.svg').scanSync({ cwd: dir })) {
    const name = file.slice(0, -'.svg'.length)
    const source = await Bun.file(join(dir, file)).text()
    const icon = svgIcon(source, `${prefix}/${name}`)
    if (typeof icon === 'string') {
      problems.set(name, icon)
      continue
    }
    set.icons[name] = icon
  }
  return { set, problems }
}
