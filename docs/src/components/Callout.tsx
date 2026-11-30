import type { PrunelleChild } from 'prunelle'

// A margin note: beside the text on wide screens, after its paragraph on narrow ones. A warning says so in words, not only in its colour (RGAA 3.1).
export function Callout({ title, tone = 'info', children }: {
  title: string
  tone?: 'info' | 'tip' | 'warning' | undefined
  children?: PrunelleChild
}) {
  return (
    <div class="note" role="note" data-tone={tone}>
      <b>{tone === 'warning' ? `Warning: ${title}` : title}</b>
      {children}
    </div>
  )
}
