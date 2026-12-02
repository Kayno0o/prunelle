// Dev only: the island chunks `prunelle dev` build export `hotMount` from here, which also puts the hooks that keep signals across a swap on the page.

import { hooks } from '../reactivity/hmr'
import { mount } from './index'

/** Renders an island again over the DOM it has, its signals starting from the values the render `previous` disposed ended with. */
export function hotMount(container: Element, render: () => Node | DocumentFragment | null, idPrefix: string | undefined, previous: () => void): () => void {
  return hooks.restore(previous, () => mount(container, render, idPrefix))
}
