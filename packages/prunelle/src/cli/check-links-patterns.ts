// The route patterns `prunelle check` matches internal links against: optional segments expanded, param matchers applied, and templated links (`/posts/${id}`) matched segment by segment.

import type { ParamMatcher, ParamMatcherMap, ParsedPatternSegment } from '../server/param-matchers'
import { parsePatternSegment } from '../server/param-matchers'

export interface DynamicSegment { kind: 'static' | 'param' | 'catchall', value: string, matcherName?: string | undefined, matcher?: ParamMatcher | undefined }

export function normalizePathname(raw: string): string {
  const cut = raw.search(/[?#]/)
  const p = cut === -1 ? raw : raw.slice(0, cut)
  return p.length > 1 && p.endsWith('/') ? (p.replace(/\/+$/, '') || '/') : p
}

export function compileDynamicPatterns(pattern: string, matchers: ParamMatcherMap): DynamicSegment[][] {
  const norm = normalizePathname(pattern)
  const parsed: ParsedPatternSegment[] = norm === '/' ? [] : norm.slice(1).split('/').map(parsePatternSegment)
  const optIdx = parsed.flatMap((s, i) => s.kind === 'optional' ? [i] : [])
  if (optIdx.length > 6) return []
  const toSeg = (s: ParsedPatternSegment): DynamicSegment => ({
    kind: s.kind === 'optional' ? 'param' : s.kind, value: s.value, matcherName: s.matcherName,
    matcher: s.matcherName !== undefined ? matchers[s.matcherName] : undefined,
  })
  const variants: DynamicSegment[][] = []
  const expand = (k: number, omitted: Set<number>): void => {
    if (k === optIdx.length) { variants.push(parsed.filter((_, i) => !omitted.has(i)).map(toSeg)); return }
    expand(k + 1, omitted)
    omitted.add(optIdx[k]!)
    expand(k + 1, omitted)
    omitted.delete(optIdx[k]!)
  }
  expand(0, new Set())
  return variants
}

const paramAccepts = (seg: DynamicSegment, value: string): boolean => seg.matcherName === undefined || (seg.matcher !== undefined && seg.matcher(value))

export function patternMatchesPrefix(segs: readonly DynamicSegment[], complete: readonly string[], partial: string | undefined): boolean {
  let catchAll: DynamicSegment | undefined
  for (let i = 0; i < complete.length; i++) {
    const part = complete[i]!
    if (catchAll !== undefined) { if (!paramAccepts(catchAll, part)) return false; continue }
    const seg = segs[i]
    if (seg === undefined) return false
    if (seg.kind === 'catchall') { catchAll = seg; if (!paramAccepts(seg, part)) return false }
    else if (seg.kind === 'static' ? seg.value !== part : !paramAccepts(seg, part)) return false
  }
  if (catchAll !== undefined) return true
  const next = segs[complete.length]
  return next !== undefined && (partial === undefined || next.kind !== 'static' || next.value.startsWith(partial))
}

export function staticPrefixOfPattern(pattern: string): string | undefined {
  const norm = normalizePathname(pattern)
  if (norm === '/') return undefined
  const kept: string[] = []
  for (const seg of norm.slice(1).split('/')) {
    if (parsePatternSegment(seg).kind !== 'static') break
    kept.push(seg)
  }
  return kept.length > 0 ? `/${kept.join('/')}` : undefined
}

function segMatchesPattern(tSeg: string, pSeg: DynamicSegment): boolean {
  if (!tSeg.includes('\0')) return pSeg.kind === 'static' ? pSeg.value === tSeg : paramAccepts(pSeg, tSeg)
  if (pSeg.kind !== 'static') return true
  const pieces = tSeg.split('\0')
  let pos = 0
  for (let i = 0; i < pieces.length; i++) {
    const piece = pieces[i]!
    if (piece === '') continue
    if (i === 0 && !pSeg.value.startsWith(piece)) return false
    if (i === pieces.length - 1 && !pSeg.value.endsWith(piece)) return false
    const idx = pSeg.value.indexOf(piece, pos)
    if (idx === -1) return false
    pos = idx + piece.length
  }
  return true
}

export function patternMatchesTemplate(pat: readonly DynamicSegment[], tSegs: readonly string[]): boolean {
  const matchAt = (ti: number, pi: number): boolean => {
    if (ti === tSegs.length && pi === pat.length) return true
    if (pi === pat.length) return false
    const pSeg = pat[pi]!
    if (pSeg.kind === 'catchall') {
      for (let k = ti; k < tSegs.length; k++)
        if (!tSegs[k]!.includes('\0') && !paramAccepts(pSeg, tSegs[k]!)) return false
      return ti < tSegs.length
    }
    if (ti === tSegs.length) return false
    const tSeg = tSegs[ti]!
    if (!tSeg.includes('\0')) return segMatchesPattern(tSeg, pSeg) && matchAt(ti + 1, pi + 1)
    if (segMatchesPattern(tSeg, pSeg) && matchAt(ti + 1, pi + 1)) return true
    if (tSeg === '\0') {
      for (let nextPi = pi + 2; nextPi <= pat.length; nextPi++)
        if (matchAt(ti + 1, nextPi)) return true
    }
    return false
  }
  return matchAt(0, 0)
}
