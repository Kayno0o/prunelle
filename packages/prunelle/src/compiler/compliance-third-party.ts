// The rgpd/third-party-url warnings of a JSX element: a literal URL, a URL the source does not show, and a URL given to a component.

import type { JSXAttribute, JSXElement } from 'oxc-parser'
import type { CompilerWarning } from './mistakes'
import { findAttr } from './compliance-rgaa'
import type { ConstResolver } from './compliance-urls'
import { thirdPartyComponentLoads, thirdPartyLoads, unreadableLoads } from './compliance-urls'

export const THIRD_PARTY_FIX = 'self-host it (e.g. the fonts key of prunelle.config.ts or public/) or wrap it in <ConsentGate category="...">'

/** Warns about the URLs a plain element loads, the ones prunelle can read and the ones it cannot, but not a `src` that only passes a prop on (its call sites are checked). */
export function checkThirdPartyElement(
  element: JSXElement,
  tag: string,
  filename: string,
  isIgnored: (offset: number) => boolean,
  warnings: CompilerWarning[],
  forwarded: WeakSet<JSXAttribute>,
  resolveConst?: ConstResolver,
): void {
  const named = new Set<string>()
  for (const load of thirdPartyLoads(element, tag, resolveConst)) {
    named.add(load.attr)
    if (isIgnored(load.start))
      continue
    warnings.push({
      rule: 'rgpd/third-party-url',
      urlOrigin: load.origin,
      start: load.start,
      message: `[rgpd/third-party-url] <${tag} ${load.attr}="${load.url}"> in ${filename} loads a third-party resource without consent: ${THIRD_PARTY_FIX}.`,
    })
  }
  for (const load of unreadableLoads(element, tag, resolveConst)) {
    // An attribute that already names a third-party URL has its warning.
    if (named.has(load.attr) || isIgnored(load.start) || (load.attr === 'src' && forwarded.has(findAttr(element.openingElement.attributes, 'src')!)))
      continue
    warnings.push({
      rule: 'rgpd/third-party-url',
      start: load.start,
      message: `[rgpd/third-party-url] <${tag} ${load.attr}={...}> in ${filename} loads a URL prunelle cannot read, which may be another site's: ${THIRD_PARTY_FIX}, or add // prunelle-ignore rgpd/third-party-url when it always stays on this site.`,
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
  resolveConst?: ConstResolver,
): void {
  for (const load of thirdPartyComponentLoads(element, tag, resolveConst)) {
    if (isIgnored(load.start))
      continue
    warnings.push({
      rule: 'rgpd/third-party-url',
      urlOrigin: load.origin,
      start: load.start,
      message: `[rgpd/third-party-url] <${tag} ${load.attr}="${load.url}"> in ${filename} gives a third-party URL to a component that may load it without consent: ${THIRD_PARTY_FIX}.`,
    })
  }
}
