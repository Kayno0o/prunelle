// The polite live region a swap announces itself in, shared by `spa()` and `regions()`.

export const ANNOUNCER_ID = '__pru-spa-announcer'

function applySrOnlyStyle(el: HTMLElement): void {
  const s = el.style
  s.position = 'absolute'
  s.width = '1px'
  s.height = '1px'
  s.padding = '0'
  s.margin = '-1px'
  s.overflow = 'hidden'
  s.clip = 'rect(0,0,0,0)'
  s.whiteSpace = 'nowrap'
  s.border = '0'
}


// A screen reader speaks a live region's change only once the region is in the page, and only when its text differs:
// the region is emptied now and filled on the next frame, so a new region, a moved one and a repeated title are all heard.
export function announce(text: string): void {
  let region = document.getElementById(ANNOUNCER_ID)
  if (region === null) {
    region = document.createElement('div')
    region.id = ANNOUNCER_ID
    region.setAttribute('role', 'status')
    region.setAttribute('aria-live', 'polite')
    region.setAttribute('aria-atomic', 'true')
    applySrOnlyStyle(region)
    document.body.appendChild(region)
  }
  region.textContent = ''
  requestAnimationFrame(() => {
    region.textContent = text
  })
}
