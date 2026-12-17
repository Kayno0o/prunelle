// Claiming the SSR nodes of a list or an insert while hydrating (`dom-claim`): only the islands that render one load it.

import { hydrateCursor, isHydrating, isRangeEnd, moveCursor, textAfter } from './index'

// Returned by frag(), fragRange(), and fragInsert() when hydrating in place: truthy for conditionals/fallbacks, skipped by DOM inserters.
export const HYDRATED: Node = {} as unknown as Node

/** Advance past an optional SSR text node (`<!-->text<!-->` or `<!--><!-->`) to the closing comment marker. */
export function skipText(marker: Node): Node | null {
  const next = marker.nextSibling
  return next && next.nodeType === 3 ? next.nextSibling : next
}

/** Advance past an SSR-bracketed dynamic range (`<!--k[-->...<!--k]-->` or `<!---->...<!---->`) to its closing comment marker. */
export function skipRange(marker: Node): Node | null {
  const balanced = marker.nodeType === 8 && (marker as Comment).data === 'k['
  let depth = balanced ? 1 : 0
  let cur = marker.nextSibling
  while (cur) {
    if (cur.nodeType === 8) {
      if (!balanced) return cur
      const data = (cur as Comment).data
      if (data === 'k[') depth++
      else if (data === 'k]' && --depth === 0) return cur
    }
    cur = cur.nextSibling
  }
  return null
}

// Moves the hydration cursor past the SSR range of a root fragment's dynamic child (`<!--k[-->...<!--k]-->` or `<!---->text<!---->`) and returns its opening marker; null when not hydrating.
export function claimRange(): Node | null {
  const start = hydrateCursor()
  if (!start || start.nodeType !== 8 || isRangeEnd(start)) return null
  moveCursor(true, skipRange(start)?.nextSibling ?? null)
  return start
}

// A text child of a root fragment, claimed from the SSR markup while hydrating; a dynamic one sits between `<!---->` markers.
export function fragText(data: string, dynamic?: boolean): Text {
  if (dynamic) {
    const start = claimRange()
    if (start) return textAfter(start)
  }
  else {
    const cur = hydrateCursor()
    if (cur && cur.nodeType === 3) {
      moveCursor(true, cur.nextSibling)
      return cur as Text
    }
  }
  return document.createTextNode(data)
}

export function frag(...nodes: (Node | null)[]): Node | null {
  const first = nodes.find(n => n && n !== HYDRATED && n.parentNode && n.parentNode.nodeType !== 11)
  if (first) {
    const parent = first.parentNode!
    let prev: Node | null = null
    for (const n of nodes) {
      if (!n || n === HYDRATED)
        continue
      if (n.parentNode === parent) {
        prev = n
        continue
      }
      const tail = n.nodeType === 11 ? n.lastChild : n
      parent.insertBefore(n, prev ? prev.nextSibling : first)
      if (prev && tail)
        prev = tail
    }
    return HYDRATED
  }
  let f: DocumentFragment | null = null
  let hydrated = false
  for (const n of nodes) {
    if (n === HYDRATED)
      hydrated = true
    else if (n)
      (f ??= document.createDocumentFragment()).appendChild(n)
  }
  return f ?? (hydrated ? HYDRATED : null)
}

export function claimLoop(parent: Node, fn: () => void, skip = 0, startMarker?: Node | null): boolean {
  if (!isHydrating()) return false
  let cur: Node | null
  if (startMarker) {
    cur = startMarker.nextSibling
  }
  else {
    cur = parent.firstChild
    for (let i = 0; i < skip && cur; i++) {
      cur = cur.nextSibling
      while (cur && (cur as unknown as { __pruAnchor?: boolean }).__pruAnchor)
        cur = cur.nextSibling
    }
  }
  const prev = !cur || isRangeEnd(cur) ? moveCursor(false, null) : moveCursor(true, cur)
  try { fn() }
  finally { moveCursor(...prev) }
  return true
}

// The siblings from `from` up to, not including, `to`; undefined when there are none.
function between(from: Node | null, to: Node | null): Node[] | undefined {
  const nodes: Node[] = []
  for (let n = from; n && n !== to; n = n.nextSibling)
    nodes.push(n)
  return nodes.length ? nodes : undefined
}

// `nodes` is the SSR range the render claimed through template() (a fragment hydrates to null, so the caller learns its nodes here).
export function claimInsert<T>(
  parent: Node,
  marker: Node | null,
  fn: () => T,
  startMarker?: Node | null,
): { result: T, marker: Node | null, claimed: Node | null, nodes: Node[] | undefined, consumed: boolean } {
  if (!isHydrating())
    return { result: fn(), marker, claimed: null, nodes: undefined, consumed: false }

  let claimed: Node | null
  if (startMarker !== undefined) {
    const first = startMarker === null ? parent.firstChild : startMarker.nextSibling
    claimed = first === marker || (first !== null && isRangeEnd(first)) ? null : first
  }
  else {
    claimed = marker === null ? parent.firstChild : marker.nodeType === 8 ? null : marker
  }
  const prev = claimed === null ? moveCursor(false, null) : moveCursor(true, claimed)
  let result: T
  let end: Node | null
  let tail: Node | null
  try {
    result = fn()
    end = hydrateCursor()
  }
  finally {
    tail = moveCursor(...prev)[1]
  }
  const consumed = claimed !== null && end !== claimed
  if (startMarker !== undefined) {
    const firstNow = startMarker === null ? parent.firstChild : startMarker.nextSibling
    const nodes = between(firstNow, marker)
    // A fragment hydrates to HYDRATED (or null for legacy callers): the server's nodes from where its cursor stopped were never claimed.
    const at = nodes?.indexOf(tail!) ?? 0
    if ((result === null || result === HYDRATED) && at > 0)
      nodes!.splice(at).forEach(n => parent.removeChild(n))
    return { result, marker, claimed, nodes, consumed }
  }
  if (marker === null) {
    const from = claimed !== null && claimed.parentNode === parent ? claimed : parent.firstChild
    return { result, marker: null, claimed, nodes: claimed !== null ? between(from, end) : undefined, consumed }
  }
  if (claimed === null)
    return { result, marker, claimed, nodes: undefined, consumed: false }

  // The anchor goes after the claimed range; a text value or a nested insert moves no cursor and claims the one node.
  const anchor = document.createComment('')
  ;(anchor as unknown as { __pruAnchor?: boolean }).__pruAnchor = true
  const from = claimed.parentNode === parent ? claimed : null
  parent.insertBefore(anchor, consumed ? end : from?.nextSibling ?? null)
  return { result, marker: anchor, claimed, nodes: consumed && from !== null ? between(from, anchor) : undefined, consumed }
}

export function eachStatic<T>(
  parent: Node,
  marker: Node | null,
  items: readonly T[] | null | undefined,
  render: (item: T, index: number) => Node,
  skip = 0,
): void {
  if (!items || items.length === 0)
    return
  let startMarker: Node | null | undefined
  let insertBefore = marker
  if (marker !== null && marker.nodeType === 8 && (marker as Comment).data === 'k[') {
    const close = skipRange(marker)
    if (close !== null) {
      startMarker = marker
      insertBefore = close
    }
  }
  if (claimLoop(parent, () => {
    for (let i = 0; i < items.length; i++) {
      const node = render(items[i]!, i)
      if (node != null && node !== HYDRATED && node.parentNode !== parent)
        parent.insertBefore(node, insertBefore)
    }
  }, skip, startMarker)) {
    return
  }
  const f = document.createDocumentFragment()
  for (let i = 0; i < items.length; i++) {
    const node = render(items[i]!, i)
    if (node != null)
      f.appendChild(node)
  }
  parent.insertBefore(f, insertBefore)
}

export function withoutHydrating<T>(fn: () => T): T {
  if (!isHydrating()) return fn()
  const prev = moveCursor(false, null)
  try { return fn() }
  finally { moveCursor(...prev) }
}
