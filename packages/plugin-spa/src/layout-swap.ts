// Layout-aware outlet matching and partial DOM swapping for @prunellejs/spa.

import { replaceRangeKeeping } from 'prunelle/swap'

const OPEN_PREFIX = 'pru-l:'
const CLOSE_PREFIX = '/pru-l:'

export interface LayoutOutlet {
  key: string
  start: Comment
  end: Comment
}

/** Collects well-formed `<!--pru-l:key-->...<!--/pru-l:key-->` outlet ranges inside `root`, ordered outermost to innermost. */
export function findLayoutOutlets(root: ParentNode): LayoutOutlet[] {
  const doc = root.ownerDocument ?? document
  const walker = doc.createTreeWalker(root, 128)
  const opens = new Map<string, Comment>()
  const outlets: LayoutOutlet[] = []
  let node = walker.nextNode() as Comment | null
  while (node !== null) {
    const data = node.data
    if (data.startsWith(OPEN_PREFIX)) {
      const key = data.slice(OPEN_PREFIX.length)
      if (key && !opens.has(key))
        opens.set(key, node)
    }
    else if (data.startsWith(CLOSE_PREFIX)) {
      const key = data.slice(CLOSE_PREFIX.length)
      const start = opens.get(key)
      if (start !== undefined && start.parentNode !== null && start.parentNode === node.parentNode) {
        opens.delete(key)
        outlets.push({ key, start, end: node })
      }
    }
    node = walker.nextNode() as Comment | null
  }
  // Closing tags appear innermost-first; reverse to outermost-first.
  outlets.reverse()
  return outlets
}

/** Ordered comma-separated keys of currently mounted layout outlets for the `x-pru-spa-layouts` request header. */
export function currentLayoutKeys(): string {
  const outlets = findLayoutOutlets(document.body)
  if (outlets.length === 0)
    return ''
  return outlets.map(o => o.key).join(',')
}

// Updates `aria-current="page"` on nav links in preserved outer layouts so server-rendered navigation reflects the new URL.
function syncPreservedNavCurrent(nextUrl: URL, start: Comment, end: Comment): void {
  const nextPath = `${nextUrl.pathname}${nextUrl.search}`
  for (const link of document.body.querySelectorAll<HTMLAnchorElement>('nav a[href], a[aria-current="page"]')) {
    if ((start.compareDocumentPosition(link) & 4) !== 0 && (link.compareDocumentPosition(end) & 4) !== 0)
      continue
    if (link.origin === nextUrl.origin && link.hash === '' && `${link.pathname}${link.search}` === nextPath) {
      if (link.closest('nav') !== null || link.getAttribute('aria-current') === 'page')
        link.setAttribute('aria-current', 'page')
    }
    else if (link.getAttribute('aria-current') === 'page') {
      link.removeAttribute('aria-current')
    }
  }
}

/**
 * Finds the deepest layout outlet shared by `document.body` and `nextBody`, swaps only the nodes inside that range
 * while preserving outer layouts and inner `[data-persist]` elements, and returns `true` when a partial swap ran.
 */
export function swapLayoutOutlet(nextBody: HTMLElement, nextUrl: URL, existingAnnouncer: HTMLElement | null): boolean {
  const liveOutlets = findLayoutOutlets(document.body)
  if (liveOutlets.length === 0)
    return false
  const nextOutlets = findLayoutOutlets(nextBody)
  if (nextOutlets.length === 0)
    return false
  const nextByKey = new Map<string, LayoutOutlet>()
  for (const outlet of nextOutlets)
    nextByKey.set(outlet.key, outlet)

  // Pick the deepest (innermost) layout key shared by both live and incoming documents.
  for (let i = liveOutlets.length - 1; i >= 0; i--) {
    const live = liveOutlets[i]!
    const incoming = nextByKey.get(live.key)
    if (incoming === undefined)
      continue
    const content = document.createDocumentFragment()
    let cur = incoming.start.nextSibling
    while (cur !== null && cur !== incoming.end) {
      const next = cur.nextSibling
      content.appendChild(cur)
      cur = next
    }
    const keep = existingAnnouncer !== null ? new Set<Node>([existingAnnouncer]) : undefined
    if (!replaceRangeKeeping(live.start, live.end, content, keep))
      return false
    syncPreservedNavCurrent(nextUrl, live.start, live.end)
    return true
  }
  return false
}
