// File-based route matcher: static > matched param > param > optional > catch-all priority sorting + param extraction.

import type { ParamMatcher, ParamMatcherMap } from './param-matchers'
import type { RequestPath } from './request-path'
import { BUILTIN_PARAM_MATCHERS, parsePatternSegment } from './param-matchers'
import { decodeRequestPath } from './request-path'

const enum SegmentKind {
  Static = 0,
  Param = 1,
  OptionalParam = 2,
  CatchAll = 3,
}

interface CompiledSegment {
  kind: SegmentKind
  /** Exact literal for Static, parameter name for Param/OptionalParam/CatchAll. */
  value: string
  matcherName?: string | undefined
  matcher?: ParamMatcher | undefined
}

interface RoutePattern<T> {
  path: string
  segments: CompiledSegment[]
  isStatic: boolean
  hasCatchAll: boolean
  /** Number of optional segments omitted to produce this concrete match variant. */
  omittedOptionals: number
  /** The catch-all takes a segment holding an encoded separator, left encoded. */
  encodedSlashes: boolean
  data: T
}

export interface RouteOptions {
  encodedSlashes?: boolean | undefined
}

export interface RouteMatch<T> {
  data: T
  params: Record<string, string>
}

const MAX_OPTIONAL_SEGMENTS = 6

// One trailing slash is dropped; a repeated one is left, so `//` and `/about//` both stay unmatched instead of `//` serving the home page.
function normalizePath(path: string): string {
  return path.length > 1 && path.endsWith('/') && !path.endsWith('//') ? path.slice(0, -1) : path
}

/**
 * Segment specificity rank:
 * Static (9) > SpecificMatchedParam (8) > SlugMatchedParam (7) > Param (6) > OptionalSpecificMatched (5) > OptionalSlugMatched (4) > OptionalParam (3) > End (2) > MatchedCatchAll (1) > CatchAll (0).
 * Lexicographic comparison guarantees exact static > matched param > param > optional > catch-all for any shared prefix
 * (e.g. `/docs/:slug` beats `/docs/:section/*rest`, `/docs/:a/:b` beats `/docs/*rest`, and `integer`/`uuid` beat `slug`).
 */
function segmentRank(seg: CompiledSegment | undefined): number {
  if (seg === undefined)
    return 2
  if (seg.kind === SegmentKind.Static)
    return 9
  if (seg.kind === SegmentKind.Param)
    return seg.matcherName === undefined ? 6 : (seg.matcherName === 'slug' ? 7 : 8)
  if (seg.kind === SegmentKind.OptionalParam)
    return seg.matcherName === undefined ? 3 : (seg.matcherName === 'slug' ? 4 : 5)
  return seg.matcherName !== undefined ? 1 : 0
}

function compareRoutes<T>(a: RoutePattern<T>, b: RoutePattern<T>): number {
  const len = Math.max(a.segments.length, b.segments.length)
  for (let i = 0; i < len; i++) {
    const diff = segmentRank(b.segments[i]) - segmentRank(a.segments[i])
    if (diff !== 0)
      return diff
  }
  return a.omittedOptionals - b.omittedOptionals
}

function toCompiledSegment(seg: string, matchers: ParamMatcherMap): CompiledSegment {
  const parsed = parsePatternSegment(seg)
  const matcher = parsed.matcherName !== undefined ? matchers[parsed.matcherName] : undefined
  if (parsed.kind === 'catchall')
    return { kind: SegmentKind.CatchAll, value: parsed.value, matcherName: parsed.matcherName, matcher }
  if (parsed.kind === 'optional')
    return { kind: SegmentKind.OptionalParam, value: parsed.value, matcherName: parsed.matcherName, matcher }
  if (parsed.kind === 'param')
    return { kind: SegmentKind.Param, value: parsed.value, matcherName: parsed.matcherName, matcher }
  return { kind: SegmentKind.Static, value: parsed.value }
}

/** Expands optional segments into concrete flat variants (include-first, omit-second) so matching runs with zero recursion. */
function expandOptionalVariants(base: CompiledSegment[]): { segments: CompiledSegment[], omitted: number }[] {
  const optIndexes: number[] = []
  for (let i = 0; i < base.length; i++) {
    if (base[i]!.kind === SegmentKind.OptionalParam)
      optIndexes.push(i)
  }
  if (optIndexes.length === 0)
    return [{ segments: base, omitted: 0 }]
  if (optIndexes.length > MAX_OPTIONAL_SEGMENTS)
    throw new Error(`prunelle: route pattern has ${optIndexes.length} optional segments (maximum supported is ${MAX_OPTIONAL_SEGMENTS}).`)

  const variants: { segments: CompiledSegment[], omitted: number }[] = []
  const build = (optPos: number, omittedSet: Set<number>): void => {
    if (optPos === optIndexes.length) {
      const segments = omittedSet.size === 0 ? base : base.filter((_, idx) => !omittedSet.has(idx))
      variants.push({ segments, omitted: omittedSet.size })
      return
    }
    build(optPos + 1, omittedSet)
    omittedSet.add(optIndexes[optPos]!)
    build(optPos + 1, omittedSet)
    omittedSet.delete(optIndexes[optPos]!)
  }
  build(0, new Set())
  return variants
}

function compileRoutePatterns<T>(path: string, data: T, matchers: ParamMatcherMap, options?: RouteOptions): RoutePattern<T>[] {
  const norm = normalizePath(path)
  const clean = norm === '/' ? '' : norm.replace(/^\/|\/$/g, '')
  const rawSegments = clean === '' ? [] : clean.split('/')
  const baseSegments: CompiledSegment[] = []
  let isStatic = true
  let hasCatchAll = false

  for (let i = 0; i < rawSegments.length; i++) {
    const compiled = toCompiledSegment(rawSegments[i]!, matchers)
    if (compiled.kind !== SegmentKind.Static)
      isStatic = false
    if (compiled.kind === SegmentKind.CatchAll)
      hasCatchAll = true
    baseSegments.push(compiled)
  }

  const encodedSlashes = options?.encodedSlashes === true
  if (isStatic)
    return [{ path: norm, segments: baseSegments, isStatic: true, hasCatchAll: false, omittedOptionals: 0, encodedSlashes, data }]

  return expandOptionalVariants(baseSegments).map(({ segments, omitted }) => ({
    path: norm,
    segments,
    isStatic: false,
    hasCatchAll,
    omittedOptionals: omitted,
    encodedSlashes,
    data,
  }))
}

interface RouteTerminal<T> {
  readonly priority: number
  readonly data: T
  readonly paramIndices: readonly number[]
  readonly paramNames: readonly string[]
  readonly catchAllName: string | undefined
  readonly catchAllIndex: number
  readonly matcherName: string | undefined
  readonly matcher: ParamMatcher | undefined
  readonly encodedSlashes: boolean
}

interface ParamEdge<T> {
  readonly rank: number
  readonly matcherName: string | undefined
  readonly matcher: ParamMatcher | undefined
  readonly node: TrieNode<T>
}

interface TrieNode<T> {
  staticChildren: Map<string, TrieNode<T>> | undefined
  paramEdges: ParamEdge<T>[] | undefined
  end: RouteTerminal<T> | undefined
  catchAlls: RouteTerminal<T>[] | undefined
}

function createTrieNode<T>(): TrieNode<T> {
  return { staticChildren: undefined, paramEdges: undefined, end: undefined, catchAlls: undefined }
}

function isInvalidSegment(seg: string): boolean {
  return seg === '' || seg === '.' || seg === '..'
}

function isRefusedSegment(parts: readonly string[], encoded: ReadonlySet<number> | undefined, k: number): boolean {
  return (encoded !== undefined && encoded.has(k)) || isInvalidSegment(parts[k]!)
}

function buildRouteTrie<T>(patterns: readonly RoutePattern<T>[]): TrieNode<T> {
  const root = createTrieNode<T>()
  for (let priority = 0; priority < patterns.length; priority++) {
    const route = patterns[priority]!
    const segs = route.segments
    let cur = root
    const paramIndices: number[] = []
    const paramNames: string[] = []
    let catchAllSeg: CompiledSegment | undefined
    let catchAllIndex = -1

    for (let j = 0; j < segs.length; j++) {
      const seg = segs[j]!
      if (seg.kind === SegmentKind.CatchAll) {
        catchAllSeg = seg
        catchAllIndex = j
        break
      }
      if (seg.kind === SegmentKind.Static) {
        let map = cur.staticChildren
        if (map === undefined) {
          map = new Map()
          cur.staticChildren = map
        }
        let next = map.get(seg.value)
        if (next === undefined) {
          next = createTrieNode<T>()
          map.set(seg.value, next)
        }
        cur = next
      }
      else {
        paramIndices.push(j)
        paramNames.push(seg.value)
        const rank = segmentRank(seg)
        let edges = cur.paramEdges
        if (edges === undefined) {
          edges = []
          cur.paramEdges = edges
        }
        let edge: ParamEdge<T> | undefined
        for (let e = 0; e < edges.length; e++) {
          const cand = edges[e]!
          if (cand.rank === rank && cand.matcherName === seg.matcherName) {
            edge = cand
            break
          }
        }
        if (edge === undefined) {
          edge = { rank, matcherName: seg.matcherName, matcher: seg.matcher, node: createTrieNode<T>() }
          // Keep descending rank order without invoking Array.prototype.sort.
          let pos = edges.length
          while (pos > 0 && edges[pos - 1]!.rank < rank)
            pos--
          edges.splice(pos, 0, edge)
        }
        cur = edge.node
      }
    }

    if (catchAllSeg !== undefined) {
      const term: RouteTerminal<T> = {
        priority,
        data: route.data,
        paramIndices,
        paramNames,
        catchAllName: catchAllSeg.value,
        catchAllIndex,
        matcherName: catchAllSeg.matcherName,
        matcher: catchAllSeg.matcher,
        encodedSlashes: route.encodedSlashes,
      }
      if (cur.catchAlls === undefined)
        cur.catchAlls = [term]
      else
        cur.catchAlls.push(term)
    }
    else if (cur.end === undefined) {
      cur.end = {
        priority,
        data: route.data,
        paramIndices,
        paramNames,
        catchAllName: undefined,
        catchAllIndex: -1,
        matcherName: undefined,
        matcher: undefined,
        encodedSlashes: false,
      }
    }
  }
  return root
}

function matchCatchAlls<T>(
  catchAlls: readonly RouteTerminal<T>[],
  parts: readonly string[],
  encoded: ReadonlySet<number> | undefined,
  depth: number,
): RouteTerminal<T> | undefined {
  const len = parts.length
  for (let i = 0; i < catchAlls.length; i++) {
    const ca = catchAlls[i]!
    let ok = true
    for (let k = depth; k < len; k++) {
      const invalid = ca.encodedSlashes ? isInvalidSegment(parts[k]!) : isRefusedSegment(parts, encoded, k)
      if (invalid || (ca.matcherName !== undefined && (ca.matcher === undefined || !ca.matcher(parts[k]!)))) {
        ok = false
        break
      }
    }
    if (ok)
      return ca
  }
  return undefined
}

function matchParamEdges<T>(
  edges: readonly ParamEdge<T>[],
  part: string,
  parts: readonly string[],
  encoded: ReadonlySet<number> | undefined,
  depth: number,
): RouteTerminal<T> | undefined {
  const edgeLen = edges.length
  let i = 0
  while (i < edgeLen) {
    const rank = edges[i]!.rank
    let groupEnd = i + 1
    while (groupEnd < edgeLen && edges[groupEnd]!.rank === rank)
      groupEnd++
    if (groupEnd === i + 1) {
      const edge = edges[i]!
      if (edge.matcherName === undefined || (edge.matcher !== undefined && edge.matcher(part))) {
        const hit = matchTrie(edge.node, parts, encoded, depth + 1)
        if (hit !== undefined)
          return hit
      }
    }
    else {
      let best: RouteTerminal<T> | undefined
      for (let g = i; g < groupEnd; g++) {
        const edge = edges[g]!
        if (edge.matcherName === undefined || (edge.matcher !== undefined && edge.matcher(part))) {
          const hit = matchTrie(edge.node, parts, encoded, depth + 1)
          if (hit !== undefined && (best === undefined || hit.priority < best.priority))
            best = hit
        }
      }
      if (best !== undefined)
        return best
    }
    i = groupEnd
  }
  return undefined
}

function matchTrie<T>(
  startNode: TrieNode<T>,
  parts: readonly string[],
  encoded: ReadonlySet<number> | undefined,
  startDepth: number,
): RouteTerminal<T> | undefined {
  let node = startNode
  let depth = startDepth
  const len = parts.length
  while (depth < len) {
    const part = parts[depth]!
    const isEncoded = encoded !== undefined && encoded.has(depth)
    const staticChildren = node.staticChildren
    const edges = node.paramEdges
    const catchAlls = node.catchAlls

    // Iterative fast path when only one transition can apply at this node (no backtracking needed).
    if (edges === undefined && catchAlls === undefined) {
      if (isEncoded || staticChildren === undefined)
        return undefined
      const next = staticChildren.get(part)
      if (next === undefined)
        return undefined
      node = next
      depth++
      continue
    }
    if (staticChildren === undefined && catchAlls === undefined && edges !== undefined && edges.length === 1) {
      if (isEncoded || isInvalidSegment(part))
        return undefined
      const edge = edges[0]!
      if (edge.matcherName !== undefined && (edge.matcher === undefined || !edge.matcher(part)))
        return undefined
      node = edge.node
      depth++
      continue
    }

    if (!isEncoded && staticChildren !== undefined) {
      const next = staticChildren.get(part)
      if (next !== undefined) {
        const hit = matchTrie(next, parts, encoded, depth + 1)
        if (hit !== undefined)
          return hit
      }
    }
    if (edges !== undefined && !isEncoded && !isInvalidSegment(part)) {
      const hit = matchParamEdges(edges, part, parts, encoded, depth)
      if (hit !== undefined)
        return hit
    }
    return catchAlls !== undefined ? matchCatchAlls(catchAlls, parts, encoded, depth) : undefined
  }
  if (node.end !== undefined)
    return node.end
  return node.catchAlls !== undefined ? matchCatchAlls(node.catchAlls, parts, encoded, depth) : undefined
}

export class Router<T> {
  readonly #staticRoutes = new Map<string, T>()
  readonly #dynamicRoutes: RoutePattern<T>[] = []
  readonly #matchers: ParamMatcherMap
  #trie: TrieNode<T> | undefined = undefined

  constructor(matchers: ParamMatcherMap = BUILTIN_PARAM_MATCHERS) {
    this.#matchers = matchers
  }

  /** Adds the route at `path`, or replaces the one already there. */
  add(path: string, data: T, options?: RouteOptions): void {
    const compiled = compileRoutePatterns(path, data, this.#matchers, options)
    const first = compiled[0]!
    if (first.isStatic) {
      this.#staticRoutes.set(first.path, data)
      return
    }
    for (let i = this.#dynamicRoutes.length - 1; i >= 0; i--) {
      if (this.#dynamicRoutes[i]!.path === first.path)
        this.#dynamicRoutes.splice(i, 1)
    }
    for (const pattern of compiled)
      this.#dynamicRoutes.push(pattern)
    this.#trie = undefined
  }

  /** Matches a decoded request path; a string is a URL pathname, decoded first. */
  match(input: string | RequestPath): RouteMatch<T> | undefined {
    const path = typeof input === 'string' ? decodeRequestPath(input) : input
    if (path === undefined)
      return undefined

    if (path.staticPath !== undefined) {
      const exact = this.#staticRoutes.get(normalizePath(path.staticPath))
      if (exact !== undefined)
        return { data: exact, params: {} }
    }

    if (this.#dynamicRoutes.length === 0)
      return undefined

    let trie = this.#trie
    if (trie === undefined) {
      this.#dynamicRoutes.sort(compareRoutes)
      trie = buildRouteTrie(this.#dynamicRoutes)
      this.#trie = trie
    }

    const parts = path.segments
    const hit = matchTrie(trie, parts, path.encoded, 0)
    if (hit === undefined)
      return undefined

    const params: Record<string, string> = {}
    const indices = hit.paramIndices
    const names = hit.paramNames
    for (let i = 0; i < indices.length; i++)
      params[names[i]!] = parts[indices[i]!]!
    if (hit.catchAllName !== undefined)
      params[hit.catchAllName] = parts.slice(hit.catchAllIndex).join('/')
    return { data: hit.data, params }
  }
}
