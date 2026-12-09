/** @jsxImportSource prunelle */
// A value drawn as an inline SVG on the server: 0 B of JS, and no `style` attribute for a strict CSP.

import { encodeQr } from './qr'

export interface QrCodeProps {
  /** Encoded as UTF-8, in byte mode at error correction level M. */
  value: string
  /** What the code stands for, for a screen reader (default: the value). */
  label?: string | undefined
  class?: string | undefined
}

// One rectangle per run of dark modules in a row.
function pathOf(rows: readonly (readonly boolean[])[]): string {
  let d = ''
  rows.forEach((row, y) => {
    for (let x = 0; x < row.length; x++) {
      if (!row[x])
        continue
      let end = x
      while (row[end + 1])
        end++
      d += `M${x} ${y}h${end - x + 1}v1h-${end - x + 1}z`
      x = end
    }
  })
  return d
}

export function QrCode(props: QrCodeProps) {
  const rows = encodeQr(props.value)
  const span = rows.length + 8
  return (
    <svg data-ui="qr" class={props.class} viewBox={`-4 -4 ${span} ${span}`} role="img" aria-label={props.label ?? props.value} shape-rendering="crispEdges">
      <path d={pathOf(rows)} fill="currentColor" />
    </svg>
  )
}
