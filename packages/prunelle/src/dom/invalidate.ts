// Lazy-loaded client invalidation handler for `action({ invalidates })`: dispatches `pru:invalidate` and refreshes matching `<Region>`s or `@prunellejs/spa`.

type InvalidateTarget = string | { tag?: string }

interface InvalidateHooks {
  __pruR?: ((name: string) => void) | undefined
  __pruI?: (() => void) | undefined
}

function normalizePath(pathname: string): string {
  return pathname.endsWith('/') && pathname.length > 1 ? pathname.slice(0, -1) : pathname
}

export function applyInvalidates(raw: string): void {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  }
  catch (err) {
    console.error('[prunelle] invalid x-pru-invalidates header:', err)
    return
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || typeof window === 'undefined')
    return
  if (typeof CustomEvent !== 'undefined')
    window.dispatchEvent(new CustomEvent('pru:invalidate', { detail: { targets: parsed } }))
  const hooks = globalThis as unknown as InvalidateHooks
  if (hooks.__pruR === undefined && hooks.__pruI === undefined)
    return
  const path = typeof location === 'undefined' ? '' : normalizePath(location.pathname)
  let pathHit = false
  const tags = new Set<string>()
  for (const target of parsed as InvalidateTarget[]) {
    if (typeof target === 'string') {
      const prefix = target.endsWith('/*')
      const clean = prefix ? (target.slice(0, -2) === '' ? '' : normalizePath(target.slice(0, -2))) : normalizePath(target)
      if (prefix ? (clean === '' || path === clean || path.startsWith(`${clean}/`)) : path === clean)
        pathHit = true
    }
    else if (target !== null && typeof target === 'object' && typeof target.tag === 'string' && target.tag !== '') {
      tags.add(target.tag)
    }
  }
  if (hooks.__pruR !== undefined && typeof document !== 'undefined') {
    for (const el of document.querySelectorAll<HTMLElement>('[data-pru-region]')) {
      const name = el.getAttribute('data-pru-region')
      if (!name)
        continue
      if (tags.has(name) || (hooks.__pruI === undefined && pathHit && el.parentElement?.closest('[data-pru-region]') === null))
        hooks.__pruR(name)
    }
  }
  if (hooks.__pruI !== undefined) {
    let unmatchedTag = false
    for (const tag of tags) {
      if (typeof document === 'undefined' || document.querySelector(`[data-pru-region="${CSS.escape(tag)}"]`) === null) {
        unmatchedTag = true
        break
      }
    }
    if (pathHit || unmatchedTag)
      hooks.__pruI()
  }
}
