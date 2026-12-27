// Loaded by `useAction` / `actionStub` only once a submit fails with field errors, leaves marks to undo, or returns `x-pru-invalidates`.

export { applyInvalidates as inv } from './invalidate'

// Each field `errors` names gets `aria-invalid` and is described by the element of its form whose whole text is its message: the first after it, else the last before it (RGAA 11.10, 11.11). A field the app or `Field` marked itself is left alone; `data-pru-err` keeps what its `aria-describedby` was, to undo the marks at the next submit.
export function markFields(form: HTMLFormElement, errors: Record<string, string> = {}): void {
  const all = [...form.querySelectorAll('*')]
  for (const field of [...form.elements] as HTMLInputElement[]) {
    const was = field.getAttribute('data-pru-err')
    if (was !== null) {
      field.removeAttribute('data-pru-err')
      field.removeAttribute('aria-invalid')
      was ? field.setAttribute('aria-describedby', was) : field.removeAttribute('aria-describedby')
    }
    const message = Object.hasOwn(errors, field.name) && errors[field.name]
    if (!message || field.hasAttribute('aria-invalid'))
      continue
    const matches = (el: Element) => el.textContent!.trim() === message
    const shows = (el: Element) => matches(el) && ![...el.children].some(matches)
    const shown = all.find(el => shows(el) && field.compareDocumentPosition(el) & 4) ?? all.findLast(shows)
    const before = field.getAttribute('aria-describedby') || ''
    field.setAttribute('data-pru-err', before)
    field.setAttribute('aria-invalid', 'true')
    if (shown)
      field.setAttribute('aria-describedby', `${before} ${shown.id ||= freeId(form, field.name)}`.trim())
  }
}

// An id no element of the document holds yet, so two forms with a same-named field do not share one.
function freeId(form: HTMLFormElement, name: string): string {
  const base = `pru-err-${name.replace(/\s+/g, '-')}`
  let id = base
  for (let n = 1; form.ownerDocument.getElementById(id); n++) id = `${base}-${n}`
  return id
}
