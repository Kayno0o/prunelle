// The rgpd/third-party-url warnings of a JSX element: a literal URL, a URL the source does not show, and a URL given to a component.

import type { JSXElement } from 'oxc-parser'
import type { CompilerWarning } from './mistakes'
import { thirdPartyComponentLoads, thirdPartyLoads, unreadableLoads } from './compliance-urls'

const FIX = 'self-host it (e.g. the fonts key of prunelle.config.ts or public/) or wrap it in <ConsentGate category="...">'

/** Warns about the URLs a plain element loads, the ones prunelle can read and the ones it cannot. */
export function checkThirdPartyElement(
  element: JSXElement,
  tag: string,
  filename: string,
  isIgnored: (offset: number) => boolean,
  warnings: CompilerWarning[],
): void {
  const named = new Set<string>()
  for (const load of thirdPartyLoads(element, tag)) {
    named.add(load.attr)
    if (isIgnored(load.start))
      continue
    warnings.push({
      rule: 'rgpd/third-party-url',
      urlOrigin: load.origin,
      start: load.start,
      message: `[rgpd/third-party-url] <${tag} ${load.attr}="${load.url}"> in ${filename} loads a third-party resource without consent: ${FIX}.`,
    })
  }
  for (const load of unreadableLoads(element, tag)) {
    // An attribute that already names a third-party URL has its warning.
    if (named.has(load.attr) || isIgnored(load.start))
      continue
    warnings.push({
      rule: 'rgpd/third-party-url',
      start: load.start,
      message: `[rgpd/third-party-url] <${tag} ${load.attr}={...}> in ${filename} loads a URL prunelle cannot read, which may be another site's: ${FIX}, or add // prunelle-ignore rgpd/third-party-url when it always stays on this site.`,
    })
  }
}

/** Warns about a third-party URL given to a component, which may load it. */
export function checkThirdPartyComponent(
  element: JSXElement,
  tag: string,
  filename: string,
  isIgnored: (offset: number) => boolean,
  warnings: CompilerWarning[],
): void {
  for (const load of thirdPartyComponentLoads(element, tag)) {
    if (isIgnored(load.start))
      continue
    warnings.push({
      rule: 'rgpd/third-party-url',
      urlOrigin: load.origin,
      start: load.start,
      message: `[rgpd/third-party-url] <${tag} ${load.attr}="${load.url}"> in ${filename} gives a third-party URL to a component that may load it without consent: ${FIX}.`,
    })
  }
}
