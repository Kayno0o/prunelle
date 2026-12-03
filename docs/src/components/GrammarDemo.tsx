import { signal } from 'prunelle'

const BASE = 'prunelle'

const GRAMMARS = [
  ['prunelle', 'Prunelle', 'Printed book: rules, plum & gold, eye controls'],
  ['orbit', 'Orbit', 'Starry sky, 1px hairlines, amber accent'],
  ['editorial', 'Editorial', 'Warm paper, serif display, top-ruled cards'],
  ['workshop', 'Workshop', '2px ink frames, offset shadow, tactile'],
  ['console', 'Console', 'Dense monospace, crisp gridlines, dark-first'],
  ['soft', 'Soft', 'Borderless tinted surfaces, pill controls'],
  ['bare', 'Bare', 'Behavior & layout floor only'],
] as const

const stripped: HTMLLinkElement[] = []

// The page's sheets bundle the base grammar with the site's own styles, so only their `@layer pru-ui` rules are taken out.
function stripPageUiLayer(): void {
  if (stripped.length)
    return
  for (const s of document.styleSheets) {
    const link = s.ownerNode
    if (!(link instanceof HTMLLinkElement) || !link.href.startsWith(location.origin))
      continue
    for (let i = s.cssRules.length; i--;) {
      const r = s.cssRules[i]
      if (r instanceof CSSLayerBlockRule && r.name === 'pru-ui') {
        s.deleteRule(i)
        if (!stripped.includes(link))
          stripped.push(link)
      }
    }
  }
}

// Re-inserting the removed rules' text loses some of them (the checkbox tick, the input font), so each sheet is parsed again from its cached file.
function restorePageUiLayer(): void {
  for (const old of stripped.splice(0)) {
    const fresh = old.cloneNode() as HTMLLinkElement
    fresh.onload = () => old.remove()
    old.after(fresh)
  }
}

export function GrammarDemo() {
  const active = signal<string>(BASE)

  const pick = (id: string) => {
    active.value = id
    let live = document.getElementById('pru-live-grammar') as HTMLLinkElement | null
    if (id === BASE) {
      restorePageUiLayer()
      live?.remove()
      return
    }
    stripPageUiLayer()
    if (!live) {
      live = document.createElement('link')
      live.id = 'pru-live-grammar'
      live.rel = 'stylesheet'
      document.head.appendChild(live)
    }
    live.href = `/grammars/${id}.css`
  }

  return (
    <div data-layout="stack" style="--ui-gap:1rem">
      <div data-layout="cluster" style="--ui-gap:0.45rem">
        {GRAMMARS.map(([id, label, note]) => (
          <button
            key={id}
            type="button"
            data-ui="button"
            data-size="sm"
            data-tone={active.value === id ? 'accent' : undefined}
            data-variant={active.value === id ? 'solid' : 'outline'}
            aria-pressed={active.value === id ? 'true' : 'false'}
            title={note}
            onClick={() => pick(id)}
          >
            {label}
          </button>
        ))}
      </div>
      <p role="status" style="margin:0;font-family:var(--ui-font-mono);font-size:0.78rem;color:var(--ui-muted)">
        Active grammar: <strong style="color:var(--ui-accent)">{active.value}</strong> — eject with{' '}
        <code>prunelle ui-eject {active.value}</code>
      </p>
    </div>
  )
}
