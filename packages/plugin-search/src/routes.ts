// Whether a concrete path fits a route pattern of the manifest (`/blog/:slug`, `/:page=integer?`, `/docs/*rest`).
// A param matcher (`=integer`) is read as any segment: the index only needs to know the app routes the path.
export function matchesRoute(pattern: string, path: string): boolean {
  return fits(pattern.split('/').filter(seg => seg !== ''), path.split('/').filter(part => part !== ''))
}

function fits(segs: readonly string[], parts: readonly string[]): boolean {
  const [seg, ...nextSegs] = segs
  if (seg === undefined)
    return parts.length === 0
  if (seg.startsWith('*'))
    return true
  const param = seg.startsWith(':')
  if (param && seg.endsWith('?') && fits(nextSegs, parts))
    return true
  const [part, ...nextParts] = parts
  return part !== undefined && (param || seg === part) && fits(nextSegs, nextParts)
}
