// Gives a drag handle a role and an accessible name, built from the item it moves when the page left it bare.

import type { DndLabels } from '../labels/dnd'
import { fill } from './announce'

const CONTROLS = 'button,input,select,textarea,[role="button"]'
const NAMED_IMAGE = 'img[alt]:not([alt=""])'
const SPACES = /\s+/g
const MAX_NAME = 40

// Handles named here rather than by the page, which are named again once their item registers.
const named = /* @__PURE__ */ new WeakSet<HTMLElement>()
// Watches the item of each, so the name follows its text.
const watchers = /* @__PURE__ */ new WeakMap<HTMLElement, { watcher: MutationObserver, item: HTMLElement }>()

// The item's text without that of the controls it holds, which name themselves (`Milk` for `Milk` and a `Delete` button).
function ownText(item: HTMLElement): string | null {
  const copy = item.cloneNode(true) as HTMLElement

  for (const control of copy.querySelectorAll(CONTROLS))
    control.remove()

  return copy.textContent
}

// What the item holds, in a few words: its own label, else the alt of its first image, else its text.
function itemName(item: HTMLElement | undefined): string {
  if (!item)
    return ''

  const candidates = [item.getAttribute('aria-label'), item.querySelector(NAMED_IMAGE)?.getAttribute('alt'), ownText(item)]
  const text = (candidates.find(candidate => candidate !== null && candidate !== undefined && candidate.trim() !== '') ?? '').replaceAll(SPACES, ' ').trim()

  return text.length > MAX_NAME ? `${text.slice(0, MAX_NAME - 1)}…` : text
}

// Whether the page already names `el`: its own text or image, or a label it wrote, which this never replaces.
function isNamedByPage(el: HTMLElement): boolean {
  const written = el.matches('[aria-label],[aria-labelledby]') && !named.has(el)

  return written || Boolean(el.textContent?.trim()) || el.querySelector(NAMED_IMAGE) !== null
}

export function nameHandle(el: HTMLElement, labels: DndLabels, item?: HTMLElement): void {
  if (!el.matches('[role],a,button,input,summary'))
    el.setAttribute('role', 'button')

  if (isNamedByPage(el))
    return

  const what = itemName(item)

  el.setAttribute('aria-label', what === '' ? labels.handle : fill(labels.handleItem, { item: what }))
  named.add(el)

  if (!item || watchers.get(el)?.item === item)
    return

  watchers.get(el)?.watcher.disconnect()

  const watcher = new MutationObserver(() => nameHandle(el, labels, item))

  watcher.observe(item, { childList: true, characterData: true, subtree: true })
  watchers.set(el, { watcher, item })
}

// Whether `nameHandle` named this handle, so it is named again once its item registers.
export function wasNamedHere(el: HTMLElement): boolean {
  return named.has(el)
}
