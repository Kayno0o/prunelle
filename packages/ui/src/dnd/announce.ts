// Pinned to the top corner: left where it falls, after the page, it would add a pixel to a layout filling the screen and give it a scrollbar.
const OFFSCREEN = 'position:absolute;top:0;left:0;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)'
const FIRST_WRITE_DELAY_MS = 100
const NBSP = ' '

// Replaces each `{name}` of a label with its value.
export function fill(template: string, values: Record<string, string | number>): string {
  return template.replaceAll(/\{(\w+)\}/g, (whole, name: string) => String(values[name] ?? whole))
}

// Says `text` to a screen reader through one polite live region, made on first use and kept off screen.
// It lives in the open modal dialog holding `within`, since a modal makes the rest of the page inert, and in the body otherwise.
export function announce(text: string, within: Element | null = document.activeElement): void {
  const host = within?.closest('dialog') ?? document.body
  let region = host.querySelector<HTMLElement>(':scope > [data-pru-announce]')

  if (!region) {
    region = host.appendChild(document.createElement('div'))
    region.setAttribute('data-pru-announce', '')
    region.setAttribute('aria-live', 'polite')
    region.style.cssText = OFFSCREEN

    // A region put in the page and filled at once is often not read, so the first words wait for it to have been there; a call meanwhile has already written its newer words.
    const fresh = region

    setTimeout(() => fresh.textContent ||= text, FIRST_WRITE_DELAY_MS)

    return
  }

  // The same words twice in a row are not read again unless the text changed.
  region.textContent = region.textContent === text ? text + NBSP : text
}
