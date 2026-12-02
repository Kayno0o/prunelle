// Dev only: `prunelle dev` swaps a hydrated island's code in the open page. island.ts reaches this behind `process.env.NODE_ENV !== 'production'`, so a production build holds none of it.

import type { hotMount } from './hot'

/** What the loader keeps of a hydrated island, for the swap to render it again. */
export interface HotRender { props: Record<string, unknown>, idPrefix: string }

export interface HotIsland extends HTMLElement {
  _d: (() => void) | undefined
  _hr: HotRender | undefined
}

type HotChunk = { default: (props: Record<string, unknown>) => Node | DocumentFragment | null, hotMount: typeof hotMount }

/** Points `el` at the chunk the edit built and, when it has hydrated, renders it again from the new code with the values its signals held. */
export async function hotSwapIsland(el: HotIsland, chunk: string): Promise<void> {
  el.setAttribute('c', chunk)
  const previous = el._d
  const kept = el._hr
  // One still waiting for its strategy loads the new chunk when that fires.
  if (previous === undefined || kept === undefined)
    return
  const loaded = await import(chunk) as HotChunk
  if (el._d !== previous || !el.isConnected)
    return
  previous()
  el._d = undefined
  el._d = loaded.hotMount(el, () => loaded.default(kept.props), kept.idPrefix, previous)
}
