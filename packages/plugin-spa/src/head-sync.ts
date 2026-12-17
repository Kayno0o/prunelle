// Zero-FOUC `<head>` stylesheet, inline-style CSP, metadata, and module-script sync for `@prunellejs/spa`.

// Framework inline styles shipped in <head> so SPA navigation never injects unhashed <style> tags.
const PRUNELLE_BUILTIN_STYLES = new Set([
  'pru-island,pru-slot{display:contents}',
  'pru-s{display:contents}',
  'pru-island,pru-slot,pru-s{display:contents}',
])

// Inline <style> blocks present on initial document load already have their SHA-256 hashes in this document's CSP.
const initialStylesByDoc = new WeakMap<Document, Set<string>>()

export function recordInitialInlineStyles(doc: Document): Set<string> {
  let set = initialStylesByDoc.get(doc)
  if (set === undefined) {
    set = new Set([...doc.querySelectorAll('style')].map(s => s.textContent ?? '').filter(Boolean))
    initialStylesByDoc.set(doc, set)
  }
  return set
}

const SYNC_HEAD_SELECTOR = 'meta[name="description"],meta[name="robots"],meta[name="pru-route-params"],meta[property^="og:"],meta[name^="twitter:"],link[rel="canonical"],link[rel="alternate"][hreflang],link[rel="icon"],link[rel="apple-touch-icon"],link[rel="mask-icon"],script[type="application/ld+json"]'

function hasStrictStyleCsp(csp: string | null | undefined): boolean {
  if (!csp)
    return false
  const directives = new Map<string, string>()
  for (const part of csp.split(';')) {
    const trimmed = part.trim()
    if (!trimmed)
      continue
    const space = trimmed.search(/\s/)
    const name = (space === -1 ? trimmed : trimmed.slice(0, space)).toLowerCase()
    const value = space === -1 ? '' : trimmed.slice(space + 1)
    if (!directives.has(name))
      directives.set(name, value)
  }
  const effective = directives.get('style-src-elem') ?? directives.get('style-src') ?? directives.get('default-src')
  return effective !== undefined && !effective.includes("'unsafe-inline'")
}

// A static export has no header: its policy is a <meta>, and every policy applies at once, so one strict policy is enough.
export function hasBlockedInlineStyle(nextDoc: Document, csp: string | null | undefined): boolean {
  if (!hasStrictStyleCsp(csp) && !hasStrictStyleCsp(nextDoc.querySelector('meta[http-equiv="content-security-policy" i]')?.getAttribute('content')))
    return false
  const initialInlineStyles = recordInitialInlineStyles(document)
  for (const style of nextDoc.querySelectorAll('style')) {
    const txt = style.textContent ?? ''
    if (txt && !PRUNELLE_BUILTIN_STYLES.has(txt) && !initialInlineStyles.has(txt))
      return true
  }
  return false
}

// Whether the browser has a feature named `Interface.member` or `css:<declaration>`.
function hasFeature(token: string): boolean {
  if (token.startsWith('css:'))
    return CSS.supports(token.slice(4))
  const [iface, member] = token.split('.')
  const proto = (globalThis as unknown as Record<string, { prototype?: object } | undefined>)[iface!]?.prototype
  return proto !== undefined && member! in proto
}

// A page's own inline script does not run after a swap, so a plugin that needs a module there marks its script `data-pru-swap-import="<url>"`, with the features that make it unnecessary in `data-pru-swap-unless`.
export function importSwapScripts(nextDoc: Document): void {
  for (const script of nextDoc.querySelectorAll<HTMLScriptElement>('script[data-pru-swap-import]')) {
    const url = new URL(script.dataset.pruSwapImport!, location.href)
    if (url.origin === location.origin && !script.dataset.pruSwapUnless?.split(' ').every(hasFeature))
      void import(url.href)
  }
}

/** Imports new same-origin head module scripts (e.g. core's region client) and preserves `data-pru-build` / `data-pru-runtime` across navigations. */
export function syncHeadModuleScripts(nextDoc: Document): void {
  const existingSrcs = new Set<string>()
  let hostScript: HTMLScriptElement | null = null
  for (const cur of document.head.querySelectorAll<HTMLScriptElement>('script[type="module"][src]')) {
    hostScript ??= cur
    const raw = cur.getAttribute('src')
    if (raw)
      existingSrcs.add(new URL(raw, location.href).href)
  }
  for (const script of nextDoc.head.querySelectorAll<HTMLScriptElement>('script[type="module"][src]')) {
    const rawSrc = script.getAttribute('src')
    if (!rawSrc)
      continue
    const scriptUrl = new URL(rawSrc, location.href)
    if (scriptUrl.origin !== location.origin)
      continue
    const buildId = script.getAttribute('data-pru-build')
    const runtimeSrc = script.getAttribute('data-pru-runtime')
    if (buildId !== null && document.head.querySelector('script[data-pru-build]') === null) {
      // Stamp on an existing module script (or a non-executable JSON script tag) so strict CSP + Trusted Types never block setting `script.src`.
      const target = hostScript ?? document.head.appendChild(Object.assign(document.createElement('script'), { type: 'application/json' }))
      target.setAttribute('data-pru-build', buildId)
      if (runtimeSrc !== null && !target.hasAttribute('data-pru-runtime'))
        target.setAttribute('data-pru-runtime', runtimeSrc)
    }
    if (!existingSrcs.has(scriptUrl.href)) {
      existingSrcs.add(scriptUrl.href)
      void import(scriptUrl.href).catch((err) => {
        console.error('[prunelle] failed to load module script:', scriptUrl.href, err)
      })
    }
  }
}

export async function prepareHeadStyles(nextDoc: Document): Promise<{ commit: () => void, abort: () => void }> {
  const currentLinks = [...document.head.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')]
  const currentByHref = new Map<string, HTMLLinkElement>()
  for (const el of currentLinks)
    currentByHref.set(el.getAttribute('href') ?? '', el)

  const nextHrefs = new Set<string>()
  // Every link this call puts in the head: the added ones and the copies of kept ones that had to move.
  const added: HTMLLinkElement[] = []
  const moved: HTMLLinkElement[] = []
  const waitLoads: Promise<void>[] = []
  const track = (link: HTMLLinkElement): void => {
    waitLoads.push(new Promise<void>((resolve) => {
      link.addEventListener('load', () => resolve(), { once: true })
      link.addEventListener('error', () => resolve(), { once: true })
    }))
    added.push(link)
  }

  // The next page's stylesheets in the order it serves them, each as the link that stands for it here: the kept one, or a copy of the served one with every attribute it came with.
  const order: HTMLLinkElement[] = []
  for (const nextEl of nextDoc.head.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')) {
    const href = nextEl.getAttribute('href') ?? ''
    if (!href)
      continue
    nextHrefs.add(href)
    order.push(currentByHref.get(href) ?? document.importNode(nextEl, true))
  }

  // Layer order and cascade follow the order the next page serves, kept links included. A kept link taken out and put back would leave the page unstyled until it loaded again: a copy takes the place, and the original goes once the copy loaded.
  let last: HTMLLinkElement | undefined
  for (const [at, link] of order.entries()) {
    let el = link
    const fresh = !el.isConnected
    if (last === undefined) {
      const firstKept = order.find(other => other.isConnected)
      if (fresh && firstKept !== undefined)
        firstKept.before(el)
      else if (fresh)
        document.head.append(el)
    }
    else if (fresh || !(last.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING)) {
      if (!fresh) {
        moved.push(el)
        el = el.cloneNode() as HTMLLinkElement
        order[at] = el
      }
      last.after(el)
    }
    if (!currentLinks.includes(el))
      track(el)
    last = el
  }

  if (waitLoads.length > 0)
    await Promise.race([Promise.all(waitLoads), new Promise<void>(r => setTimeout(r, 1500))])

  return {
    abort() {
      for (const el of added)
        el.remove()
    },
    commit() {
      for (const [href, el] of currentByHref) {
        if (!nextHrefs.has(href))
          el.remove()
      }
      for (const el of moved)
        el.remove()
      // Sync non-builtin <head> <style> tags (skipping pru-island/pru-s styles already covered in <head>).
      const nextHeadStyles = new Set<string>()
      for (const nextStyle of nextDoc.head.querySelectorAll('style')) {
        const txt = nextStyle.textContent ?? ''
        if (txt && !PRUNELLE_BUILTIN_STYLES.has(txt))
          nextHeadStyles.add(txt)
      }
      const existingStyles = new Set<string>()
      for (const curStyle of document.head.querySelectorAll('style')) {
        const txt = curStyle.textContent ?? ''
        if (!PRUNELLE_BUILTIN_STYLES.has(txt) && !nextHeadStyles.has(txt))
          curStyle.remove()
        else if (txt)
          existingStyles.add(txt)
      }
      for (const nextStyle of nextDoc.head.querySelectorAll('style')) {
        const txt = nextStyle.textContent ?? ''
        if (txt && !PRUNELLE_BUILTIN_STYLES.has(txt) && !existingStyles.has(txt)) {
          document.head.appendChild(document.importNode(nextStyle, true))
          existingStyles.add(txt)
        }
      }
      // Sync <html lang>, <html dir>, <title>, and head metadata tags
      const nextLang = nextDoc.documentElement.getAttribute('lang')
      if (nextLang)
        document.documentElement.setAttribute('lang', nextLang)
      const nextDir = nextDoc.documentElement.getAttribute('dir')
      if (nextDir)
        document.documentElement.setAttribute('dir', nextDir)
      else
        document.documentElement.removeAttribute('dir')
      document.title = nextDoc.title

      for (const oldMeta of document.head.querySelectorAll(SYNC_HEAD_SELECTOR))
        oldMeta.remove()
      for (const nextMeta of nextDoc.head.querySelectorAll(SYNC_HEAD_SELECTOR))
        document.head.appendChild(document.importNode(nextMeta, true))
    },
  }
}
