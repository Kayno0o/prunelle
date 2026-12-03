/** @jsxImportSource prunelle */
import type { JSX } from 'prunelle/jsx-runtime'
import type { IconData } from './types'

export type IconComponentProps = Omit<JSX.IntrinsicElements['svg'], 'children' | 'innerHTML'> & { icon: IconData }

const OWNED_PROPS = new Set(['icon', 'viewBox', 'width', 'height', 'role', 'aria-hidden'])

function isName(value: unknown): boolean {
  return typeof value === 'string' && value.trim() !== ''
}

// Copies descriptors so reactive prop getters forwarded to <svg> are never invoked eagerly during setup.
function forwardAttrs(props: IconComponentProps): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(props)) {
    if (OWNED_PROPS.has(key))
      continue
    const desc = Object.getOwnPropertyDescriptor(props, key)
    if (desc !== undefined)
      Object.defineProperty(out, key, desc)
  }
  return out
}

// An icon is an image when the caller names it, and hidden from assistive tech otherwise.
export function Icon(props: IconComponentProps) {
  const named = (): boolean => isName(props['aria-label']) || isName(props['aria-labelledby'])
  return (
    <svg
      {...forwardAttrs(props)}
      viewBox={props.viewBox ?? props.icon.viewBox}
      width={props.width ?? props.icon.width}
      height={props.height ?? props.icon.height}
      role={props.role ?? (named() ? 'img' : undefined)}
      aria-hidden={props['aria-hidden'] ?? (named() ? undefined : 'true')}
      innerHTML={props.icon.body}
    />
  )
}
