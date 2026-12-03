// renderMarkdown: Bun's native Markdown renderer plus highlight hook, embedded components, heading ids and TOC.

import type { ContentHeading, MarkdownImageResolver, MarkdownImageResult, RenderMarkdownOptions } from './index'
import { sanitizeMarkdownHtml } from 'prunelle/internal/server'
import { escAttr } from 'prunelle/server'
import { currentApp } from './app'
import { expandComponents, INLINE_SLOT_CLOSE, INLINE_SLOT_OPEN } from './components'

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

const TABLE_TAG_RE = /<(\/?)table(?:\s[^>]*)?>/gi
const THEAD_RE = /<thead>([\s\S]*?)<\/thead>/i
const TBODY_RE = /<tbody>([\s\S]*?)<\/tbody>/i
const BARE_TH_RE = /<th( align="(?:left|center|right)")?>/g
const FIRST_BODY_CELL_RE = /<tr><td( align="(?:left|center|right)")?>([\s\S]*?)<\/td>/g
const CELL_ALIGN_ATTR_RE = /<(th|td)([^>]*?) align="(left|center|right)"/g

function transformSimpleTable(table: string): string {
  // Respect tables that already declare accessibility scoping/headers or have no thead.
  if (/\b(?:scope|headers)\s*=/i.test(table) || !THEAD_RE.test(table))
    return table

  let colCount = 0
  let out = table.replace(THEAD_RE, (_m, headInner: string) => {
    const scopedHead = headInner.replace(BARE_TH_RE, (_th, align: string | undefined) => {
      colCount++
      return `<th scope="col"${align ?? ''}>`
    })
    return `<thead>${scopedHead}</thead>`
  })

  if (colCount >= 2) {
    out = out.replace(TBODY_RE, (fullBody, bodyInner: string) => {
      // Skip row-header promotion if tbody already uses <th> or spans cells across rows/columns.
      if (/<th\b/i.test(bodyInner) || /\b(?:col|row)span\s*=/i.test(bodyInner))
        return fullBody
      const scopedBody = bodyInner.replace(FIRST_BODY_CELL_RE, (cell, align: string | undefined, inner: string) => {
        if (stripTags(inner) === '')
          return cell
        return `<tr><th scope="row"${align ?? ''}>${inner}</th>`
      })
      return `<tbody>${scopedBody}</tbody>`
    })
  }

  return out.replace(CELL_ALIGN_ATTR_RE, '<$1$2 style="text-align:$3"')
}

// Bun's GFM tables give bare `<table>` with bare `<th>` and an `align` attribute: RGAA 5.7 wants headers scoped,
// 5.6 the first column of a wider table as row headers, and 10.1 no presentation attribute.
// Attributed, nested, or already-scoped raw HTML tables are left untouched.
function scopeTableHeaders(html: string): string {
  if (!html.includes('<table>'))
    return html
  let out = ''
  let cursor = 0
  let depth = 0
  let topStart = -1
  let topIsBare = false
  let hasNested = false

  TABLE_TAG_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = TABLE_TAG_RE.exec(html)) !== null) {
    const isClose = m[1] === '/'
    if (!isClose) {
      if (depth === 0) {
        topStart = m.index
        topIsBare = m[0] === '<table>'
        hasNested = false
      }
      else {
        hasNested = true
      }
      depth++
    }
    else if (depth > 0) {
      depth--
      if (depth === 0 && topStart !== -1) {
        const end = m.index + m[0].length
        out += html.slice(cursor, topStart)
        const tableHtml = html.slice(topStart, end)
        out += topIsBare && !hasNested ? transformSimpleTable(tableHtml) : tableHtml
        cursor = end
        topStart = -1
      }
    }
  }
  return out + html.slice(cursor)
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

const IMG_MARK_OPEN = '\uE002'
const IMG_MARK_CLOSE = '\uE003'

interface RenderState {
  readonly allowedSlotPrefixes: Set<string>
  readonly imgLoadingToken: string
  hasDeferredImages: boolean
}

function rewriteMarkdownImages(
  html: string,
  resolveImageFn: MarkdownImageResolver,
  file: string | undefined,
  state: RenderState,
): string {
  const mark = `${IMG_MARK_OPEN}${state.imgLoadingToken}${IMG_MARK_CLOSE}`
  return html.replace(/<img\b([^>]*?)>/gi, (full, attrs: string) => {
    state.hasDeferredImages = true
    const srcMatch = /(?:^|\s)src="([^"]+)"/i.exec(attrs)
    if (!srcMatch)
      return `${mark}${full}`
    const resolved = resolveImageFn(decodeHtmlEntities(srcMatch[1]!), file)
    if (!resolved)
      return `${mark}${full}`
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
    // Defer eager/lazy assignment until top-level slot splicing so the first image in document order is eager.
    const explicitLoading = info.loading !== undefined
    parts.push(`loading="${explicitLoading ? info.loading : state.imgLoadingToken}"`, 'decoding="async"')
    const imgTag = `<img ${parts.join(' ')}>`
    const out = info.avifSrcset
      ? `<picture><source type="image/avif" srcset="${escAttr(info.avifSrcset)}"${info.sizes ? ` sizes="${escAttr(info.sizes)}"` : ''}>${imgTag}</picture>`
      : imgTag
    return explicitLoading ? `${mark}${out}` : out
  })
}

function finalizeImageLoading(html: string, imgLoadingToken: string): string {
  // The first image in document order is often the page's largest paint, which lazy loading would hold back.
  let seen = 0
  const tokenRe = new RegExp(`loading="${imgLoadingToken}"|${IMG_MARK_OPEN}${imgLoadingToken}${IMG_MARK_CLOSE}`, 'g')
  return html.replace(tokenRe, (match) => {
    const first = seen++ === 0
    return match.startsWith('loading=') ? `loading="${first ? 'eager' : 'lazy'}"` : ''
  })
}

function findDefaultImageResolver(file: string | undefined): MarkdownImageResolver | undefined {
  if (!file)
    return undefined
  return currentApp.imageResolver()
}

// CommonMark §4.5: 0–3 leading spaces, backtick info strings cannot contain backticks, fences cannot mix ` and ~.
const FENCE_OPEN_RE = /^( {0,3})(?:(`{3,})([^`\n]*)|(~{3,})([^\n]*))$/
const FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*\r?$/
let slotBatchId = 0

function renderMarkdownInternal(
  body: string,
  options: RenderMarkdownOptions,
  inheritedState?: RenderState,
): {
  html: string
  headings: ContentHeading[]
  wordCount: number
  readingMinutes: number
} {
  const slots: string[] = []
  // Cryptographically unguessable per-render slot prefix so untrusted markdown cannot forge or duplicate component slots.
  const slotPrefix = `b${++slotBatchId}-${crypto.randomUUID().slice(0, 12)}-`
  const isTopLevel = inheritedState === undefined
  const state: RenderState = inheritedState ?? {
    allowedSlotPrefixes: new Set<string>(),
    imgLoadingToken: `img-${slotPrefix}`,
    hasDeferredImages: false,
  }
  state.allowedSlotPrefixes.add(slotPrefix)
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
      (innerMd, innerOpts) => renderMarkdownInternal(innerMd, innerOpts, state),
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
    html = sanitizeMarkdownHtml(html, state.allowedSlotPrefixes)
  html = scopeTableHeaders(html)

  // 4. Image rewriting (explicit resolveImage or auto-wired @prunellejs/images; `false` disables)
  const resolveImageFn = options.resolveImage === false
    ? undefined
    : (options.resolveImage ?? findDefaultImageResolver(options.file))
  if (resolveImageFn !== undefined)
    html = rewriteMarkdownImages(html, resolveImageFn, options.file, state)

  // 5. Splice this batch's highlighted code blocks & embedded TSX components back in (loop handles components wrapping code fences)
  if (slots.length > 0) {
    const slotRe = new RegExp(`(?:<div data-pru-md-slot="${slotPrefix}(\\d+)"><\\/div>|${INLINE_SLOT_OPEN}${slotPrefix}(\\d+)${INLINE_SLOT_CLOSE})`, 'g')
    let prev = ''
    while (prev !== html) {
      prev = html
      html = html.replace(slotRe, (_m, blockIdx?: string, inlineIdx?: string) => slots[Number(blockIdx ?? inlineIdx)] ?? '')
    }
  }

  // 5b. Assign eager/lazy image loading across the full document in order (including images inside component children)
  if (isTopLevel && state.hasDeferredImages)
    html = finalizeImageLoading(html, state.imgLoadingToken)

  // 6. Add unique heading IDs & collect TOC in document order on the top-level render (including headings inside component children)
  let headings: ContentHeading[] = []
  if (isTopLevel) {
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

function stripFenceIndent(line: string, indent: number): string {
  if (indent === 0)
    return line
  let k = 0
  while (k < indent && line[k] === ' ') k++
  return line.slice(k)
}

// CommonMark §4.5 fenced code blocks in one linear pass: 0–3 space indent, >= closing fence length, unclosed extends to EOF.
function replaceFences(md: string, replace: (full: string, info: string, code: string) => string): string {
  const lines = md.split('\n')
  const out: string[] = []
  for (let i = 0; i < lines.length; i++) {
    const open = FENCE_OPEN_RE.exec(lines[i]!)
    if (open === null) {
      out.push(lines[i]!)
      continue
    }
    const indent = open[1]!.length
    const fence = open[2] ?? open[4]!
    const fenceChar = fence[0]!
    const fenceLen = fence.length
    const info = open[3] ?? open[5] ?? ''

    let close = -1
    for (let j = i + 1; j < lines.length; j++) {
      const closeMatch = FENCE_CLOSE_RE.exec(lines[j]!)
      if (closeMatch !== null && closeMatch[1]![0] === fenceChar && closeMatch[1]!.length >= fenceLen) {
        close = j
        break
      }
    }

    if (close !== -1) {
      const body = lines.slice(i + 1, close).map(line => stripFenceIndent(line, indent))
      const code = body.length > 0 ? `${body.join('\n')}\n` : ''
      out.push(replace(lines.slice(i, close + 1).join('\n'), info, code))
      i = close
      continue
    }

    // Unclosed fenced code block extends to EOF per CommonMark §4.5.
    const body = lines.slice(i + 1).map(line => stripFenceIndent(line, indent))
    out.push(replace(lines.slice(i).join('\n'), info, body.join('\n')))
    break
  }
  return out.join('\n')
}
