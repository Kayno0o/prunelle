/** @jsxImportSource prunelle */
// A title, a line and an action where a list has nothing to show yet: 0 B of JS.

import type { PrunelleChild } from 'prunelle'

export interface EmptyStateProps {
  title: string
  description?: string | undefined
  /** The heading level, so the title sits in the page's outline (default 2). */
  level?: 2 | 3 | 4 | 5 | 6 | undefined
  /** The action: a `Button` or a link. */
  children?: PrunelleChild | undefined
  class?: string | undefined
}

const HEADINGS = {
  2: (text: string) => <h2 data-part="title">{text}</h2>,
  3: (text: string) => <h3 data-part="title">{text}</h3>,
  4: (text: string) => <h4 data-part="title">{text}</h4>,
  5: (text: string) => <h5 data-part="title">{text}</h5>,
  6: (text: string) => <h6 data-part="title">{text}</h6>,
}

export function EmptyState(props: EmptyStateProps) {
  return (
    <section data-ui="empty" class={props.class}>
      {HEADINGS[props.level ?? 2](props.title)}
      {props.description && <p data-part="description">{props.description}</p>}
      {props.children !== undefined && <div data-part="action">{props.children}</div>}
    </section>
  )
}
