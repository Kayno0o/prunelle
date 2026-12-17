// `prunelle/swap`: the browser primitives a navigation plugin builds on (`@prunellejs/spa` is one): prefetching a page, swapping its document in, and keeping scroll. Browser only.

export type { EntryScroll } from './swap'
export { clearPrefetchCache, countView, fetchKeyOf, getCachedHtml, HTML_ACCEPT, inflightPrefetch, isSameDocRegionState, listenIntent, nextDocId, prefetch, prefetchCache, setDocId } from './prefetch'
export { announce, ANNOUNCER_ID, entryScroll, readScrolls, replaceKeeping, replaceRangeKeeping, restoreScroll, saveScroll, swapInTransition, syncElementAttrs, trackScroll, trustedHtml, writeScrolls } from './swap'
