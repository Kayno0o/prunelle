// A value drawn as an inline SVG on the server: 0 B of JS, and no `style` attribute for a strict CSP.
// The SVG is a string branded as HTML, as `Field` does, and its tag is never written whole: the build looks for an opening svg tag in the source (comments too) of every module an island's imports reach, a barrel's unused ones included, and adds the DOM runtime's SVG code (130 B gzipped) to every page of an app that imports `@prunellejs/ui`.

import type { Html } from 'prunelle'
import { encodeQr } from './qr'

export interface QrCodeProps {
  /** Encoded as UTF-8, in byte mode at error correction level M. */
  value: string
  /** What the code stands for, for a screen reader (default: the value). */
  label?: string | undefined
  class?: string | undefined
}

const TAG = 'svg'
const RAW_HTML_BRAND = Symbol.for('pru.html')
const escAttr = (value: string): string => value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')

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

export function QrCode(props: QrCodeProps): Html {
  const rows = encodeQr(props.value)
  const span = rows.length + 8
  const cls = props.class === undefined ? '' : ` class="${escAttr(props.class)}"`
  const svg = `<${TAG} data-ui="qr"${cls} viewBox="-4 -4 ${span} ${span}" role="img" aria-label="${escAttr(props.label ?? props.value)}" shape-rendering="crispEdges"><path d="${pathOf(rows)}" fill="currentColor"/></${TAG}>`
  return { [RAW_HTML_BRAND]: true, __html: svg } as unknown as Html
}
