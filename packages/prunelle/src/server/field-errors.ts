// A page re-rendered after a failed zero-JS submit: each field the error names gets `aria-invalid` and is described by the element of its form showing its message (RGAA 11.10, 11.11), as `useAction` does in an island.

import type { ActionErrorFlash } from './action'

const CONTROLS = new Set(['input', 'select', 'textarea'])

interface Seen { index: number, text: string }

// Numbers the elements inside the forms posting to `action`, in document order, so both passes name an element the same way.
function inForms(rewriter: HTMLRewriter, action: string, visit: (el: HTMLRewriterTypes.Element, at: number) => void): HTMLRewriter {
  const path = (url: string): string => new URL(url, 'http://x').pathname
  let index = -1
  let inside = false
  return rewriter.on('*', {
    element(el) {
      if (el.tagName === 'form') {
        const target = el.getAttribute('action')
        inside = target !== null && path(target) === path(action)
        el.onEndTag(() => void (inside = false))
      }
      else if (inside) {
        visit(el, ++index)
      }
    },
  })
}

// The element showing a field's message: the first one after the field whose whole text is the message, else the last one before it, so fields sharing "Required" each get their own.
function messageOf(seen: readonly Seen[], field: number, text: string): number | undefined {
  const matches = seen.filter(s => s.text === text).map(s => s.index)
  return matches.find(i => i > field) ?? matches.findLast(i => i < field)
}

/** `html` with the fields of the failed form tied to their messages; unchanged when the flash names no field or the page has no form posting to its action. */
export async function markFlashedFields(html: string, flash: ActionErrorFlash | undefined): Promise<string> {
  const errors = flash?.fieldErrors
  if (flash === undefined || errors === undefined || Object.keys(errors).length === 0)
    return html
  // The page escaped each message as it rendered it, and the rewriter hands text over as written.
  const escaped = new Map(Object.entries(errors).map(([name, message]) => [name, Bun.escapeHTML(message)]))

  const fields = new Map<number, string>()
  const ids = new Map<number, string | null>()
  const seen: Seen[] = []
  const open: Seen[] = []
  await inForms(new HTMLRewriter(), flash.action, (el, at) => {
    const name = el.getAttribute('name')
    if (CONTROLS.has(el.tagName) && name !== null && escaped.has(name) && !el.hasAttribute('aria-invalid'))
      fields.set(at, name)
    ids.set(at, el.getAttribute('id'))
    if (!el.canHaveContent)
      return
    const entry = { index: at, text: '' }
    open.push(entry)
    el.onEndTag(() => {
      open.pop()
      seen.push({ index: at, text: entry.text.trim() })
    })
  }).onDocument({ text(chunk) {
    for (const entry of open)
      entry.text += chunk.text
  } }).transform(new Response(html)).text()
  if (fields.size === 0)
    return html

  const describedBy = new Map<number, string>()
  const newIds = new Map<number, string>()
  for (const [at, name] of fields) {
    const shown = messageOf(seen, at, escaped.get(name)!)
    if (shown === undefined)
      continue
    const id = ids.get(shown) ?? newIds.get(shown) ?? `pru-err-${name}`
    newIds.set(shown, id)
    describedBy.set(at, id)
  }

  return inForms(new HTMLRewriter(), flash.action, (el, at) => {
    const id = newIds.get(at)
    if (id !== undefined)
      el.setAttribute('id', id)
    if (!fields.has(at))
      return
    // `data-pru-err` keeps what `aria-describedby` was, so `useAction` undoes these marks at the next submit.
    const before = el.getAttribute('aria-describedby') ?? ''
    el.setAttribute('data-pru-err', before)
    el.setAttribute('aria-invalid', 'true')
    const describe = describedBy.get(at)
    if (describe !== undefined)
      el.setAttribute('aria-describedby', `${before} ${describe}`.trim())
  }).transform(new Response(html)).text()
}
