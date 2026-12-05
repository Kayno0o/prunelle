// SSR <Head> tag collection and deduplication: innermost <title>, description, og:*, twitter:* and canonical win.

import type { RenderContext } from './context'

const TITLE_RE = /<title\b[^>]*>([\s\S]*?)<\/title>/gi
const HEAD_DEDUPE_TAG_RE = /<(meta|link)\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/gi
const HEAD_ATTR_RE = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g
const STACK_FRAME_RE = /^\s*at\s+(?:async\s+)?([A-Za-z_$][\w$]*)\s+\(/
const INTERNAL_HEAD_FRAME_RE = /^(?:callerComponentName|collectHead|Head\d*|head|ssrChild|settle|runWithRenderContext|run)$/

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

function dedupeHeadTags(html: string, seen: Set<string>): string {
  const added: string[] = []
  HEAD_DEDUPE_TAG_RE.lastIndex = 0
  const out = html.replace(HEAD_DEDUPE_TAG_RE, (full, rawTag: string, attrs: string) => {
    const key = headTagDedupeKey(rawTag.toLowerCase(), attrs)
    if (key === undefined)
      return full
    if (seen.has(key))
      return ''
    added.push(key)
    return full
  })
  for (const key of added)
    seen.add(key)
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

/** Merges rendered `<Head>` markup into `ctx`, keeping the innermost `<title>` and deduplicating meta/canonical tags. */
export function collectHead(ctx: RenderContext, rendered: string): void {
  let html = rendered
  TITLE_RE.lastIndex = 0
  const titleMatch = TITLE_RE.exec(html)
  if (titleMatch !== null) {
    // Inner page renders before outer layouts, so the first (innermost) <title> wins.
    ctx.title ??= titleMatch[0]
    TITLE_RE.lastIndex = 0
    html = html.replace(TITLE_RE, '')
  }
  if (html !== '')
    html = dedupeHeadTags(html, ctx.headKeys ??= new Set())
  if (html !== '') {
    if (ctx.headParts.length === 0)
      ctx.headParts = [html]
    else
      ctx.headParts.push(html)
  }
}
