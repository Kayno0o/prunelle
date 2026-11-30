// renderMarkdown: Bun's native Markdown renderer plus highlight hook, embedded components, heading ids and TOC.

import type { ContentHeading, MarkdownImageResolver, MarkdownImageResult, RenderMarkdownOptions } from './index'
import { sanitizeMarkdownHtml } from 'prunelle/internal/server'
import { escAttr } from 'prunelle/server'
import { currentApp } from './app'
import { expandComponents } from './components'

const HTML_ENTITY_RE = /&(?:#x([0-9a-f]+)|#(\d+)|(amp|lt|gt|quot|apos));/gi
const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: '\'',
}

function decodeHtmlEntities(text: string): string {
  return text.replace(HTML_ENTITY_RE, (m, hex: string | undefined, dec: string | undefined, named: string | undefined) => {
    if (named !== undefined)
      return NAMED_ENTITIES[named.toLowerCase()] ?? m
    const code = hex !== undefined ? Number.parseInt(hex, 16) : Number.parseInt(dec!, 10)
    return Number.isFinite(code) && code >= 0 && code <= 0x10FFFF ? String.fromCodePoint(code) : m
  })
}

const MD_TABLE_RE = /<table>[\s\S]*?<\/table>/g
const HEADER_CELL_RE = /<th( align="\w+")?>/g
const FIRST_BODY_CELL_RE = /<tr><td( align="\w+")?>([\s\S]*?)<\/td>/g
const ALIGN_ATTR_RE = / align="(left|center|right)"/g

// Bun's GFM tables give bare `<th>` and an `align` attribute: RGAA 5.7 wants headers scoped, 5.6 the first column of a wider table as row headers, and 10.1 no presentation attribute.
function scopeTableHeaders(html: string): string {
  return html.replace(MD_TABLE_RE, (table) => {
    let out = table.replace(HEADER_CELL_RE, '<th scope="col"$1>')
    if (out.indexOf('<th scope="col"') !== out.lastIndexOf('<th scope="col"'))
      out = out.replace(FIRST_BODY_CELL_RE, '<tr><th scope="row"$1>$2</th>')
    return out.replace(ALIGN_ATTR_RE, ' style="text-align:$1"')
  })
}

function slugifyHeading(text: string): string {
  return text
    .replace(/<[^>]+>/g, '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036F]/g, '')
    .normalize('NFC')
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '') || 'section'
}

function stripTags(html: string): string {
  return decodeHtmlEntities(html.replace(/<[^>]+>/g, '')).trim()
}

function allocateHeadingId(base: string, usedIds: Set<string>): string {
  if (!usedIds.has(base)) {
    usedIds.add(base)
    return base
  }
  let n = 1
  while (usedIds.has(`${base}-${n}`))
    n++
  const id = `${base}-${n}`
  usedIds.add(id)
  return id
}

function assignHeadingIds(
  html: string,
  headingLinks: boolean | undefined,
): { html: string, headings: ContentHeading[] } {
  const headings: ContentHeading[] = []
  const usedIds = new Set<string>()
  for (const m of html.matchAll(/<h[1-6]\b[^>]*\bid="([^"]+)"/gi))
    usedIds.add(m[1]!)

  const nextHtml = html.replace(/<h([1-6])>([\s\S]*?)<\/h\1>/g, (_match, levelStr: string, inner: string) => {
    const level = Number(levelStr)
    const text = stripTags(inner)
    const id = allocateHeadingId(slugifyHeading(text), usedIds)
    headings.push({ level, id, text })
    if (headingLinks && level >= 2 && !/<a\b/i.test(inner))
      return `<h${level} id="${id}"><a href="#${id}">${inner}</a></h${level}>`
    return `<h${level} id="${id}">${inner}</h${level}>`
  })
  return { html: nextHtml, headings }
}

function rewriteMarkdownImages(
  html: string,
  resolveImageFn: MarkdownImageResolver,
  file: string | undefined,
): string {
  // The first image is often the page's largest paint, which lazy loading would hold back.
  let seen = 0
  return html.replace(/<img\b([^>]*?)>/gi, (full, attrs: string) => {
    const first = seen++ === 0
    const srcMatch = /(?:^|\s)src="([^"]+)"/i.exec(attrs)
    if (!srcMatch)
      return full
    const resolved = resolveImageFn(decodeHtmlEntities(srcMatch[1]!), file)
    if (!resolved)
      return full
    const info: MarkdownImageResult = typeof resolved === 'string' ? { src: resolved } : resolved
    const altMatch = /(?:^|\s)alt="([^"]*)"/i.exec(attrs)
    const alt = altMatch ? altMatch[1]! : ''
    const titleMatch = /(?:^|\s)title="([^"]*)"/i.exec(attrs)
    const parts = [`src="${escAttr(info.src)}"`, `alt="${alt}"`]
    if (titleMatch !== null && titleMatch[1] !== '')
      parts.push(`title="${titleMatch[1]!}"`)
    if (info.srcset)
      parts.push(`srcset="${escAttr(info.srcset)}"`)
    if (info.sizes)
      parts.push(`sizes="${escAttr(info.sizes)}"`)
    if (info.width !== undefined && info.width > 0)
      parts.push(`width="${info.width}"`)
    if (info.height !== undefined && info.height > 0)
      parts.push(`height="${info.height}"`)
    parts.push(`loading="${info.loading ?? (first ? 'eager' : 'lazy')}"`, 'decoding="async"')
    const imgTag = `<img ${parts.join(' ')}>`
    if (info.avifSrcset) {
      const sizesAttr = info.sizes ? ` sizes="${escAttr(info.sizes)}"` : ''
      return `<picture><source type="image/avif" srcset="${escAttr(info.avifSrcset)}"${sizesAttr}>${imgTag}</picture>`
    }
    return imgTag
  })
}

function findDefaultImageResolver(file: string | undefined): MarkdownImageResolver | undefined {
  if (!file)
    return undefined
  return currentApp.imageResolver()
}

// CommonMark §4.5: backtick fence info strings cannot contain backticks; fences cannot mix ` and ~.
const FENCE_OPEN_RE = /^(?:(`{3,})([^`\n]*)|(~{3,})([^\n]*))$/
const FENCE_CLOSE_RE = /^(`{3,}|~{3,})[ \t]*\r?$/
let slotBatchId = 0

function renderMarkdownInternal(
  body: string,
  options: RenderMarkdownOptions,
  inheritedSlotPrefixes?: ReadonlySet<string>,
): {
  html: string
  headings: ContentHeading[]
  wordCount: number
  readingMinutes: number
} {
  const slots: string[] = []
  // Cryptographically unguessable per-render slot prefix so untrusted markdown cannot forge or duplicate component slots.
  const slotPrefix = `b${++slotBatchId}-${crypto.randomUUID().slice(0, 12)}-`
  const allowedSlotPrefixes = new Set<string>(inheritedSlotPrefixes)
  allowedSlotPrefixes.add(slotPrefix)
  let processed = body

  // 1. Extract fenced code blocks before component expansion so `<Tag>` inside ```code``` is never treated as a component
  if (options.highlight !== undefined || options.components !== undefined) {
    processed = replaceFences(processed, (full, info, code) => {
      if (options.highlight !== undefined) {
        const lang = info.trim().split(/\s+/)[0] || undefined
        const idx = slots.length
        slots.push(options.highlight(code.replace(/\n$/, ''), lang))
        return `\n\n<div data-pru-md-slot="${slotPrefix}${idx}"></div>\n\n`
      }
      // Protect code fences from component expansion when only components are configured
      const idx = slots.length
      let renderedFence = Bun.markdown.html(full, { tables: true, strikethrough: true, tasklists: true, autolinks: true })
      if (options.trusted !== true)
        renderedFence = sanitizeMarkdownHtml(renderedFence)
      slots.push(renderedFence)
      return `\n\n<div data-pru-md-slot="${slotPrefix}${idx}"></div>\n\n`
    })
  }

  // 2. Expand embedded TSX components
  if (options.components !== undefined) {
    processed = expandComponents(
      processed,
      options.components,
      options,
      slots,
      slotPrefix,
      (innerMd, innerOpts) => renderMarkdownInternal(innerMd, innerOpts, allowedSlotPrefixes),
    )
  }

  // 3. Render remaining Markdown via native Zig Bun.markdown.html
  let html = Bun.markdown.html(processed, {
    tables: true,
    strikethrough: true,
    tasklists: true,
    autolinks: true,
  })

  // 3b. Sanitize rendered Markdown HTML by default unless `trusted: true` is opted into.
  // Runs before splicing developer-supplied highlight/component slots so custom components remain intact.
  if (options.trusted !== true)
    html = sanitizeMarkdownHtml(html, allowedSlotPrefixes)
  html = scopeTableHeaders(html)

  // 4. Image rewriting (explicit resolveImage or auto-wired @prunellejs/images; `false` disables)
  const resolveImageFn = options.resolveImage === false
    ? undefined
    : (options.resolveImage ?? findDefaultImageResolver(options.file))
  if (resolveImageFn !== undefined)
    html = rewriteMarkdownImages(html, resolveImageFn, options.file)

  // 5. Splice this batch's highlighted code blocks & embedded TSX components back in (loop handles components wrapping code fences)
  if (slots.length > 0) {
    const slotRe = new RegExp(`<div data-pru-md-slot="${slotPrefix}(\\d+)"><\\/div>`, 'g')
    let prev = ''
    while (prev !== html) {
      prev = html
      html = html.replace(slotRe, (_m, idxStr: string) => slots[Number(idxStr)] ?? '')
    }
  }

  // 6. Add unique heading IDs & collect TOC in document order on the top-level render (including headings inside component children)
  let headings: ContentHeading[] = []
  if (inheritedSlotPrefixes === undefined) {
    const assigned = assignHeadingIds(html, options.headingLinks)
    html = assigned.html
    headings = assigned.headings
  }

  const words = body.trim().split(/\s+/).filter(Boolean).length
  const readingMinutes = Math.max(1, Math.ceil(words / 220))
  return { html, headings, wordCount: words, readingMinutes }
}

/** Renders Markdown via Bun's native Zig `Bun.markdown.html()`, with optional Shiki `highlight`, embedded TSX `components`, heading IDs, TOC, and reading time. */
export function renderMarkdown(body: string, options: RenderMarkdownOptions = {}): {
  html: string
  headings: ContentHeading[]
  wordCount: number
  readingMinutes: number
} {
  return renderMarkdownInternal(body, options)
}

// Fenced blocks in one pass: closing lines are indexed by fence first, so an opener never closed costs one lookup, not a scan to the end.
function replaceFences(md: string, replace: (full: string, info: string, code: string) => string): string {
  const lines = md.split('\n')
  const closers = new Map<string, number[]>()
  lines.forEach((line, index) => {
    const fence = FENCE_CLOSE_RE.exec(line)?.[1]
    if (fence === undefined)
      return
    const list = closers.get(fence)
    if (list === undefined)
      closers.set(fence, [index])
    else
      list.push(index)
  })
  const cursors = new Map<string, number>()
  const nextCloser = (fence: string, after: number): number => {
    const list = closers.get(fence) ?? []
    let cursor = cursors.get(fence) ?? 0
    while (cursor < list.length && list[cursor]! <= after) cursor++
    cursors.set(fence, cursor)
    return list[cursor] ?? -1
  }
  const out: string[] = []
  for (let i = 0; i < lines.length; i++) {
    const open = FENCE_OPEN_RE.exec(lines[i]!)
    const fence = open?.[1] ?? open?.[3]
    const close = fence === undefined ? -1 : nextCloser(fence, i)
    if (close === -1) {
      out.push(lines[i]!)
      continue
    }
    const body = lines.slice(i + 1, close)
    const code = body.length > 0 ? `${body.join('\n')}\n` : ''
    out.push(replace(lines.slice(i, close + 1).join('\n'), open![2] ?? open![4] ?? '', code))
    i = close
  }
  return out.join('\n')
}
