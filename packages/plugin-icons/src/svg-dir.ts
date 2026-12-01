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
  /** Why a file is not an icon, keyed by the icon name it would have. */
  problems: Map<string, string>
  /** What a file holds that runs script once inlined, keyed by the icon name; the icon still loads. */
  hazards: Map<string, string>
}

const SCRIPT_TAG_RE = /<script\b/i
const EVENT_ATTR_RE = /^on[a-z]+$/i
const HTML_ENTITY_RE = /&(?:#x([0-9a-f]+);?|#(\d+);?|([a-z]+);)/gi
const JAVASCRIPT_URL_RE = /(?:^|;)javascript:/i
const VBSCRIPT_URL_RE = /(?:^|;)vbscript:/i
const DATA_HTML_URL_RE = /(?:^|;)data:text\/html/i
const NAMED_ENTITIES: Record<string, string> = {
  colon: ':',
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
    found.set(name!, double ?? single ?? '')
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

function urlHazard(rawValue: string): string | undefined {
  const normalized = stripAsciiControlAndSpace(decodeHtmlEntities(rawValue))
  if (JAVASCRIPT_URL_RE.test(normalized))
    return 'a javascript: URL'
  if (VBSCRIPT_URL_RE.test(normalized))
    return 'a vbscript: URL'
  if (DATA_HTML_URL_RE.test(normalized))
    return 'a data:text/html URL'
  return undefined
}

/** What an SVG file's source holds that runs script once the icon is inlined in a page, undefined when it holds none. */
export function svgHazard(source: string): string | undefined {
  const text = source.replace(COMMENT_RE, '')
  if (SCRIPT_TAG_RE.test(text))
    return 'a <script> element'
  for (const [tag] of text.matchAll(TAG_RE)) {
    // Attributes are read whole, so `on…=` text inside a quoted value is not taken for a handler.
    for (const [, name, double, single, unquoted] of tag.slice(1, -1).matchAll(TAG_ATTR_RE)) {
      if (EVENT_ATTR_RE.test(name!))
        return 'an on* event attribute'
      const value = double ?? single ?? unquoted ?? ''
      // An iframe's srcdoc is a whole HTML page once its entities are decoded.
      const hazard = name!.toLowerCase() === 'srcdoc' ? svgHazard(decodeHtmlEntities(value)) : urlHazard(value)
      if (hazard !== undefined)
        return hazard
    }
  }
  return undefined
}

function escapeAttr(value: string): string {
  return value.replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

/** The icon drawn by an SVG file's source, or why it cannot be one. */
export function svgIcon(source: string): IconifyIcon | string {
  const svg = SVG_RE.exec(source.replace(COMMENT_RE, ''))
  if (svg === null)
    return 'holds no <svg> element'
  const attrs = attributes(svg[1]!)
  const box = attrs.get('viewBox')?.trim().split(BOX_SEPARATOR_RE).map(Number)
  const [left, top, width, height] = box?.length === 4 && box.every(Number.isFinite) ? box : [0, 0, number(attrs.get('width')), number(attrs.get('height'))]
  if (width === undefined || height === undefined || width <= 0 || height <= 0)
    return 'has no viewBox, nor a width and height, to size it: add viewBox="0 0 <width> <height>" to its <svg>'

  const paint = [...attrs].filter(([name]) => PAINT_ATTR_RE.test(name)).map(([name, value]) => ` ${name}="${escapeAttr(value)}"`).join('')
  const body = svg[2]!.trim()
  return { body: paint === '' ? body : `<g${paint}>${body}</g>`, left: left!, top: top!, width, height }
}

/** The icons of the `.svg` files directly in `dir`, undefined when the folder does not exist. */
export async function readSvgDir(prefix: string, dir: string): Promise<SvgDirSet | undefined> {
  if (!existsSync(dir))
    return undefined
  const set: IconSet = { prefix, icons: {} }
  const problems = new Map<string, string>()
  const hazards = new Map<string, string>()
  for (const file of new Bun.Glob('*.svg').scanSync({ cwd: dir })) {
    const name = file.slice(0, -'.svg'.length)
    const source = await Bun.file(join(dir, file)).text()
    const icon = svgIcon(source)
    if (typeof icon === 'string') {
      problems.set(name, icon)
      continue
    }
    set.icons[name] = icon
    const hazard = svgHazard(source)
    if (hazard !== undefined)
      hazards.set(name, hazard)
  }
  return { set, problems, hazards }
}
