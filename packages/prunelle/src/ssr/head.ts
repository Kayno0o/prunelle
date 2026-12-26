// SSR <Head> tag collection and deduplication: innermost <title>, description, og:*, twitter:* and canonical win.

import type { Html, PrunelleChild } from '../jsx-runtime'
import type { RenderContext } from './context'
import { currentRenderContext, isInSuspense } from './context'
import { raw, ssrChild } from './index'

const TITLE_RE = /<title\b[^>]*>([\s\S]*?)<\/title>/gi
const HEAD_DEDUPE_TAG_RE = /<(meta|link)\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/gi
const HEAD_ATTR_RE = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g
const STACK_FRAME_RE = /^\s*at\s+(?:async\s+)?([A-Za-z_$][\w$]*)\s+\(/
const INTERNAL_HEAD_FRAME_RE = /^(?:callerComponentName|collectHead|canCollectHead|ssrHead|Head\d*|head|ssrChild|settle|runWithRenderContext|run)$/

function headTagDedupeKey(tag: string, attrs: string): string | undefined {
  let name = ''
  let property = ''
  let rel = ''
  HEAD_ATTR_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = HEAD_ATTR_RE.exec(attrs)) !== null) {
    const attrName = m[1]!.toLowerCase()
    const attrVal = (m[2] ?? m[3] ?? m[4] ?? '').trim().toLowerCase()
    if (attrName === 'name')
      name = attrVal
    else if (attrName === 'property')
      property = attrVal
    else if (attrName === 'rel')
      rel = attrVal
  }
  if (tag === 'meta') {
    if (name === 'description' || name.startsWith('og:') || name.startsWith('twitter:'))
      return `meta:${name}`
    if (property.startsWith('og:') || property.startsWith('twitter:'))
      return `meta:${property}`
    return undefined
  }
  if (tag === 'link' && rel.split(/\s+/).includes('canonical'))
    return 'link:canonical'
  return undefined
}

function hasMetaOrLink(html: string): boolean {
  return html.includes('<meta') || html.includes('<link') || html.includes('<META') || html.includes('<LINK')
}

function dedupeHeadTags(html: string, ctx: RenderContext): string {
  if (!hasMetaOrLink(html))
    return html
  let seen = ctx.headKeys
  let added: string[] | undefined
  HEAD_DEDUPE_TAG_RE.lastIndex = 0
  const out = html.replace(HEAD_DEDUPE_TAG_RE, (full, rawTag: string, attrs: string) => {
    const key = headTagDedupeKey(rawTag.toLowerCase(), attrs)
    if (key === undefined)
      return full
    if (seen !== undefined && seen.has(key))
      return ''
    if (added === undefined)
      added = [key]
    else
      added.push(key)
    return full
  })
  if (added !== undefined) {
    seen ??= (ctx.headKeys = new Set())
    for (let i = 0; i < added.length; i++)
      seen.add(added[i]!)
  }
  return out
}

export function callerComponentName(): string | undefined {
  const stack = new Error().stack
  if (stack === undefined)
    return undefined
  for (const line of stack.split('\n').slice(1)) {
    const match = STACK_FRAME_RE.exec(line)
    if (match !== null && !INTERNAL_HEAD_FRAME_RE.test(match[1]!))
      return match[1]!
  }
  return undefined
}

function canCollectHead(ctx: RenderContext): boolean {
  if (ctx.headersFlushed || ctx.headFlushed || isInSuspense(ctx)) {
    if (!ctx.warnedStreamHead) {
      ctx.warnedStreamHead = true
      const component = callerComponentName()
      const where = component !== undefined ? ` in ${component}` : ''
      console.warn(`prunelle: <Head>${where} was rendered inside a streamed <Suspense> boundary after <head> was already sent, so its tags were dropped; move <Head> outside <Suspense> (into the page or layout).`)
    }
    return false
  }
  return true
}

function pushHeadPart(ctx: RenderContext, html: string): void {
  if (html === '')
    return
  if (ctx.headParts.length === 0)
    ctx.headParts = [html]
  else
    ctx.headParts.push(html)
}

/** Merges rendered `<Head>` markup into `ctx`, keeping the innermost `<title>` and deduplicating meta/canonical tags. */
export function collectHead(ctx: RenderContext, rendered: string): void {
  let html = rendered
  if (html.includes('<title') || html.includes('<TITLE')) {
    // Fast path for `<Head><title>...</title></Head>` with a single `<title>` element.
    if (html.startsWith('<title') && html.endsWith('</title>') && html.indexOf('</title>') === html.length - 8) {
      ctx.title ??= html
      return
    }
    TITLE_RE.lastIndex = 0
    const titleMatch = TITLE_RE.exec(html)
    if (titleMatch !== null) {
      // Inner page renders before outer layouts, so the first (innermost) <title> wins.
      ctx.title ??= titleMatch[0]
      TITLE_RE.lastIndex = 0
      html = html.replace(TITLE_RE, '')
    }
  }
  if (html !== '')
    html = dedupeHeadTags(html, ctx)
  pushHeadPart(ctx, html)
}

/** Compiler-emitted `<Head>` helper with pre-extracted `<title>` and compile-time dedupe keys (`[key, html, ...]`), skipping runtime HTML regexes. */
export function ssrHead(title?: string, entries?: readonly string[]): string {
  const ctx = currentRenderContext()
  if (ctx === undefined || !canCollectHead(ctx))
    return ''
  if (title !== undefined && title !== '')
    ctx.title ??= title
  if (entries === undefined || entries.length === 0)
    return ''
  let seen = ctx.headKeys
  let added: string[] | undefined
  let out = ''
  for (let i = 0; i < entries.length; i += 2) {
    const key = entries[i]!
    const html = entries[i + 1]!
    if (html === '')
      continue
    if (key !== '') {
      if (seen !== undefined && seen.has(key))
        continue
      if (added === undefined)
        added = [key]
      else
        added.push(key)
    }
    out += html
  }
  if (added !== undefined) {
    seen ??= (ctx.headKeys = new Set())
    for (let i = 0; i < added.length; i++)
      seen.add(added[i]!)
  }
  pushHeadPart(ctx, out)
  return ''
}

/** Collects document <head> tags during SSR; innermost <title>, description, og:*, twitter:* and canonical win. */
export function Head(props: { children?: PrunelleChild }): Html {
  const ctx = currentRenderContext()
  if (ctx === undefined || !canCollectHead(ctx))
    return raw('')
  collectHead(ctx, ssrChild(props.children))
  return raw('')
}
