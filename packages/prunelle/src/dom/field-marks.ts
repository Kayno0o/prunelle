// Loaded by `useAction` only once a submit fails with field errors or left marks to undo, so a form that never fails ships none of it.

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
    const shows = (el: Element) => el.textContent!.trim() === message
    const shown = all.find(el => shows(el) && field.compareDocumentPosition(el) & 4) ?? all.findLast(shows)
    const before = field.getAttribute('aria-describedby') || ''
    field.setAttribute('data-pru-err', before)
    field.setAttribute('aria-invalid', 'true')
    if (shown)
      field.setAttribute('aria-describedby', `${before} ${shown.id ||= `pru-err-${field.name}`}`.trim())
  }
}
