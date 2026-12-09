// MDX-lite: embedded component expansion for Markdown bodies.

import type { MarkdownComponent, RenderMarkdownOptions } from './index'
import { raw } from 'prunelle/server'
import { parseLiteralValue } from './literal'

// What a component returned as HTML: raw HTML as it is, anything else as written, nothing as ''.
function htmlOf(value: unknown): string {
  if (value == null || value === false)
    return ''
  return typeof value === 'object' && '__html' in value ? String(value.__html) : String(value)
}

export const INLINE_SLOT_OPEN = '\uE000pru-md-slot-'
export const INLINE_SLOT_CLOSE = '\uE001'

const IDENT_CHAR_RE = /[A-Za-z0-9_$]/

// Prop names that would reach the prototype chain are dropped, however the value is written.
function setProp(props: Record<string, unknown>, name: string, value: unknown): void {
  if (name !== '__proto__' && name !== 'constructor' && name !== 'prototype')
    props[name] = value
}

// Skips a JS line or block comment at `i`. Returns new offset, -1 if not a comment, or -2 if unterminated `/*`.
function skipJsComment(src: string, i: number): number {
  if (src[i] !== '/')
    return -1
  const next = src[i + 1]
  if (next === '/') {
    const nl = src.indexOf('\n', i + 2)
    return nl === -1 ? src.length : nl + 1
  }
  if (next === '*') {
    const end = src.indexOf('*/', i + 2)
    return end === -1 ? -2 : end + 2
  }
  return -1
}

function readQuotedProp(attrSrc: string, start: number): { value: string, next: number } {
  const quote = attrSrc[start]!
  const len = attrSrc.length
  let i = start + 1
  let value = ''
  while (i < len && attrSrc[i] !== quote) {
    if (attrSrc[i] === '\\' && i + 1 < len) {
      const next = attrSrc[i + 1]!
      if (next === quote || next === '\\') {
        value += next
        i += 2
        continue
      }
    }
    value += attrSrc[i]!
    i++
  }
  return { value, next: i < len ? i + 1 : i }
}

function readBraceProp(attrSrc: string, start: number): { expr: string, next: number } {
  const len = attrSrc.length
  const exprStart = start + 1
  let i = start
  let depth = 0
  let inStr: string | null = null
  while (i < len) {
    const c = attrSrc[i]!
    if (inStr !== null) {
      if (c === '\\') {
        i += 2
        continue
      }
      if (c === inStr)
        inStr = null
      i++
      continue
    }
    if (depth > 0) {
      const afterComment = skipJsComment(attrSrc, i)
      if (afterComment === -2) {
        i = len
        break
      }
      if (afterComment >= 0) {
        i = afterComment
        continue
      }
    }
    if (c === '"' || c === '\'' || c === '`') {
      inStr = c
    }
    else if (c === '{') {
      depth++
    }
    else if (c === '}') {
      depth--
      if (depth === 0)
        break
    }
    i++
  }
  return { expr: attrSrc.slice(exprStart, i).trim(), next: i + 1 }
}

// Parse JSX-style attributes inside embedded Markdown components: title="hi" count={42} rows={[...]} flag
function parseComponentProps(attrSrc: string, tag: string, file: string | undefined): Record<string, unknown> {
  const props: Record<string, unknown> = {}
  let i = 0
  const len = attrSrc.length

  while (i < len) {
    while (i < len && /\s/.test(attrSrc[i]!)) i++
    if (i >= len) break

    const nameStart = i
    while (i < len && /[\w:-]/.test(attrSrc[i]!)) i++
    const name = attrSrc.slice(nameStart, i)
    if (!name) {
      i++
      continue
    }

    while (i < len && /\s/.test(attrSrc[i]!)) i++
    if (attrSrc[i] !== '=') {
      setProp(props, name, true)
      continue
    }
    i++ // skip '='
    while (i < len && /\s/.test(attrSrc[i]!)) i++

    const ch = attrSrc[i]
    if (ch === '"' || ch === '\'') {
      const parsed = readQuotedProp(attrSrc, i)
      setProp(props, name, parsed.value)
      i = parsed.next
    }
    else if (ch === '{') {
      const parsed = readBraceProp(attrSrc, i)
      i = parsed.next
      try {
        setProp(props, name, parseLiteralValue(parsed.expr))
      }
      catch {
        throw new Error(`@prunellejs/content: the prop "${name}" of <${tag}> in "${file ?? 'the markdown source'}" is not a literal (${parsed.expr}): write a string, number, boolean, array or object literal, or compute the value inside the component.`)
      }
    }
  }
  return props
}

// What one expansion pass has learnt about the source, so no scan is run twice over the same ground.
export interface ScanMemo {
  // Per-offset 4-bit mask of failed tag-end states at braceDepth === 0: bit 0 none, bit 1 `"`, bit 2 `'`, bit 3 `` ` ``.
  failedAt?: Uint8Array
  // Per tag name, the offset of the matching close tag (-1 for none), keyed by the end of the opening tag.
  closes: Map<string, Map<number, number>>
}

export function createScanMemo(): ScanMemo {
  return { closes: new Map() }
}

const MAX_BRACE_DEPTH = 32

function strStateBit(inStr: string | null): number {
  if (inStr === null)
    return 1
  if (inStr === '"')
    return 2
  return inStr === '\'' ? 4 : 8
}

// Find the end of an opening JSX tag (`>` or `/>`), respecting strings, comments inside `{...}`, and balanced `{...}` expressions.
function findTagEnd(src: string, start: number, memo: ScanMemo): { end: number, selfClosing: boolean } | undefined {
  let i = start
  const len = src.length
  let braceDepth = 0
  let inStr: string | null = null
  const crossed: number[] = []
  const fail = (): undefined => {
    const failedAt = memo.failedAt ??= new Uint8Array(len)
    for (let k = 0; k < crossed.length; k += 2) {
      const at = crossed[k]!
      failedAt[at] = (failedAt[at] ?? 0) | crossed[k + 1]!
    }
    return undefined
  }

  while (i < len) {
    const c = src[i]!
    if (braceDepth === 0) {
      const bit = strStateBit(inStr)
      if (((memo.failedAt?.[i] ?? 0) & bit) !== 0)
        return fail()
      crossed.push(i, bit)
    }
    if (inStr !== null) {
      if (c === '\\') { i += 2; continue }
      if (c === inStr) inStr = null
      i++
      continue
    }
    if (braceDepth > 0) {
      const afterComment = skipJsComment(src, i)
      if (afterComment === -2)
        return fail()
      if (afterComment >= 0) {
        i = afterComment
        continue
      }
    }
    if (c === '"' || c === '\'' || c === '`') {
      inStr = c
      i++
      continue
    }
    if (c === '{') {
      if (++braceDepth > MAX_BRACE_DEPTH)
        return fail()
      i++
      continue
    }
    if (c === '}') {
      braceDepth = Math.max(0, braceDepth - 1)
      i++
      continue
    }
    if (braceDepth === 0) {
      if (c === '/' && src[i + 1] === '>')
        return { end: i + 2, selfClosing: true }
      if (c === '>')
        return { end: i + 1, selfClosing: false }
    }
    i++
  }
  return fail()
}

// Returns true when the character at `idx` is escaped by an odd number of preceding backslashes.
function isBackslashEscaped(src: string, idx: number): boolean {
  let slashes = 0
  for (let k = idx - 1; k >= 0 && src[k] === '\\'; k--)
    slashes++
  return (slashes & 1) === 1
}

// Avoid matching TypeScript generics like `Array<User>` or `Record<string, T>` as component tags.
function canStartComponentTag(src: string, lt: number): boolean {
  return lt === 0 || !IDENT_CHAR_RE.test(src[lt - 1]!)
}

// Block-level slot only when the component stands alone on its line; inline components stay inside their paragraph.
function isStandaloneComponent(md: string, start: number, end: number): boolean {
  const lineStart = md.lastIndexOf('\n', start - 1) + 1
  if (!/^[ \t]*$/.test(md.slice(lineStart, start)))
    return false
  const nextNl = md.indexOf('\n', end)
  const lineEnd = nextNl === -1 ? md.length : nextNl
  return /^[ \t]*\r?$/.test(md.slice(end, lineEnd))
}

// Sticky: tested at the start of the line after a newline, it matches when that line holds nothing.
const BLANK_LINE_RE = /[ \t\r]*\n/y

// Advances past a CommonMark inline code span starting at backtick offset `start`.
// Returns the offset right after the matching closing backtick run, or -1 if unclosed: a code span ends with its paragraph, at a blank line.
function matchInlineCodeSpan(src: string, start: number): number {
  let ticks = 0
  while (start + ticks < src.length && src[start + ticks] === '`')
    ticks++
  let pos = start + ticks
  while (pos < src.length) {
    if (src[pos] === '\n') {
      BLANK_LINE_RE.lastIndex = pos + 1
      if (BLANK_LINE_RE.test(src))
        return -1
    }
    if (src[pos] === '`') {
      let run = 0
      while (pos + run < src.length && src[pos + run] === '`')
        run++
      if (run === ticks)
        return pos + run
      pos += run
      continue
    }
    pos++
  }
  return -1
}

// One pass pairs every opening tag it meets with its close, so the next unclosed tag of the same name is answered from the memo.
function findMatchingCloseTag(md: string, tagName: string, start: number, memo: ScanMemo): number {
  let closes = memo.closes.get(tagName)
  const known = closes?.get(start)
  if (known !== undefined)
    return known
  closes ??= new Map()
  memo.closes.set(tagName, closes)
  const closeTag = `</${tagName}>`
  const len = md.length
  const open = [start]
  let pos = start
  while (pos < len) {
    const ch = md[pos]!
    if (ch === '`' && !isBackslashEscaped(md, pos)) {
      const spanEnd = matchInlineCodeSpan(md, pos)
      if (spanEnd !== -1) {
        pos = spanEnd
        continue
      }
      while (pos < len && md[pos] === '`') pos++
      continue
    }
    if (ch === '<') {
      if (md.startsWith(closeTag, pos)) {
        closes.set(open.pop()!, pos)
        if (open.length === 0)
          return pos
        pos += closeTag.length
        continue
      }
      if (canStartComponentTag(md, pos) && md.startsWith(`<${tagName}`, pos) && /[\s/>]/.test(md[pos + 1 + tagName.length] ?? '')) {
        const innerEnd = findTagEnd(md, pos + 1 + tagName.length, memo)
        if (innerEnd !== undefined) {
          if (!innerEnd.selfClosing)
            open.push(innerEnd.end)
          pos = innerEnd.end
          continue
        }
      }
    }
    pos++
  }
  for (const unclosed of open)
    closes.set(unclosed, -1)
  return -1
}

export function expandComponents(
  md: string,
  components: Record<string, MarkdownComponent>,
  options: RenderMarkdownOptions,
  slots: string[],
  slotPrefix: string,
  renderMarkdown: (md: string, options: RenderMarkdownOptions) => { html: string },
): string {
  const names = Object.keys(components)
  if (names.length === 0)
    return md
  const memo = createScanMemo()

  let out = ''
  let i = 0
  const len = md.length

  while (i < len) {
    const lt = md.indexOf('<', i)
    const tick = md.indexOf('`', i)

    // Skip CommonMark inline code spans so `<Component />` inside backticks is never expanded.
    if (tick !== -1 && (lt === -1 || tick < lt)) {
      if (!isBackslashEscaped(md, tick)) {
        const spanEnd = matchInlineCodeSpan(md, tick)
        if (spanEnd !== -1) {
          out += md.slice(i, spanEnd)
          i = spanEnd
          continue
        }
      }
      let endTick = tick + 1
      while (endTick < len && md[endTick] === '`') endTick++
      out += md.slice(i, endTick)
      i = endTick
      continue
    }

    if (lt === -1) {
      out += md.slice(i)
      break
    }

    if (!canStartComponentTag(md, lt)) {
      out += md.slice(i, lt + 1)
      i = lt + 1
      continue
    }

    const match = /^<([A-Z][\w]*)(?=[\s/>])/.exec(md.slice(lt))
    if (match && !Object.hasOwn(components, match[1]!))
      throw new Error(`@prunellejs/content: unknown component <${match[1]}> in "${options.file ?? 'the markdown source'}": registered components are ${names.join(', ')}; register it in the \`components\` option, or wrap the text in backticks if it is not a component.`)
    if (!match) {
      out += md.slice(i, lt + 1)
      i = lt + 1
      continue
    }

    const tagName = match[1]!
    const tagEnd = findTagEnd(md, lt + match[0].length, memo)
    if (!tagEnd) {
      out += md.slice(i, lt + 1)
      i = lt + 1
      continue
    }

    out += md.slice(i, lt)
    const attrSrc = md.slice(lt + match[0].length, tagEnd.selfClosing ? tagEnd.end - 2 : tagEnd.end - 1)
    const props = parseComponentProps(attrSrc, tagName, options.file)
    let afterIndex = tagEnd.end

    if (!tagEnd.selfClosing) {
      const closeTag = `</${tagName}>`
      const closeIdx = findMatchingCloseTag(md, tagName, tagEnd.end, memo)
      if (closeIdx === -1) {
        throw new Error(
          `@prunellejs/content: unclosed component <${tagName}> in "${options.file ?? 'the markdown source'}": add a matching </${tagName}> closing tag, or self-close it as <${tagName} />.`,
        )
      }
      const innerMd = md.slice(tagEnd.end, closeIdx).trim()
      const innerRendered = renderMarkdown(innerMd, options)
      props.children = raw(innerRendered.html.trim())
      afterIndex = closeIdx + closeTag.length
    }

    if (options.locale !== undefined && props.locale === undefined)
      props.locale = options.locale

    const renderedHtml = htmlOf(components[tagName]!(props as never))
    const slotIdx = slots.length
    slots.push(renderedHtml)
    out += isStandaloneComponent(md, lt, afterIndex)
      ? `\n\n<div data-pru-md-slot="${slotPrefix}${slotIdx}"></div>\n\n`
      : `${INLINE_SLOT_OPEN}${slotPrefix}${slotIdx}${INLINE_SLOT_CLOSE}`
    i = afterIndex
  }

  return out
}
