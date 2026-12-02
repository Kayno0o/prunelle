// MDX-lite: embedded component expansion for Markdown bodies.

import type { MarkdownComponent, RenderMarkdownOptions } from './index'
import { ssrRaw } from 'prunelle/internal/ssr'
import { raw } from 'prunelle/server'
import { parseLiteralValue } from './literal'

// Prop names that would reach the prototype chain are dropped, however the value is written.
function setProp(props: Record<string, unknown>, name: string, value: unknown): void {
  if (name !== '__proto__' && name !== 'constructor' && name !== 'prototype')
    props[name] = value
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
      const quote = ch
      i++
      let val = ''
      while (i < len && attrSrc[i] !== quote) {
        if (attrSrc[i] === '\\' && i + 1 < len) {
          const next = attrSrc[i + 1]!
          if (next === quote || next === '\\') {
            val += next
            i += 2
            continue
          }
        }
        val += attrSrc[i]!
        i++
      }
      setProp(props, name, val)
      if (i < len) i++
    }
    else if (ch === '{') {
      let depth = 0
      const exprStart = i + 1
      let inStr: string | null = null
      while (i < len) {
        const c = attrSrc[i]!
        if (inStr !== null) {
          if (c === '\\') { i += 2; continue }
          if (c === inStr) inStr = null
        }
        else {
          if (c === '"' || c === '\'' || c === '`') inStr = c
          else if (c === '{') depth++
          else if (c === '}') {
            depth--
            if (depth === 0) break
          }
        }
        i++
      }
      const expr = attrSrc.slice(exprStart, i).trim()
      i++ // skip closing '}'
      try {
        setProp(props, name, parseLiteralValue(expr))
      }
      catch {
        throw new Error(`@prunellejs/content: the prop "${name}" of <${tag}> in "${file ?? 'the markdown source'}" is not a literal (${expr}): write a string, number, boolean, array or object literal, or compute the value inside the component.`)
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

// Find the end of an opening JSX tag (`>` or `/>`), respecting strings and balanced `{...}` expressions.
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

// Advances past a CommonMark inline code span starting at backtick offset `start`.
// Returns the offset right after the matching closing backtick run, or -1 if unclosed.
function matchInlineCodeSpan(src: string, start: number): number {
  let ticks = 0
  while (start + ticks < src.length && src[start + ticks] === '`')
    ticks++
  let pos = start + ticks
  while (pos < src.length) {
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
      if (md.startsWith(`<${tagName}`, pos) && /[\s/>]/.test(md[pos + 1 + tagName.length] ?? '')) {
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
      if (closeIdx !== -1) {
        const innerMd = md.slice(tagEnd.end, closeIdx).trim()
        const innerRendered = renderMarkdown(innerMd, options)
        props.children = raw(innerRendered.html.trim())
        afterIndex = closeIdx + closeTag.length
      }
    }

    if (options.locale !== undefined && props.locale === undefined)
      props.locale = options.locale

    const renderedHtml = ssrRaw(components[tagName]!(props as never))
    const slotIdx = slots.length
    slots.push(renderedHtml)
    out += `\n\n<div data-pru-md-slot="${slotPrefix}${slotIdx}"></div>\n\n`
    i = afterIndex
  }

  return out
}
