/** @jsxImportSource prunelle */
// Page links for a server-rendered list: plain `<a href>` navigation, 0 B of JS.

import { paginationLabels } from './labels/pagination'

export interface PaginationProps {
  /** The current page, from 1; clamped into range so a hand-typed `?page=99` still renders. */
  page: number
  pageCount: number
  /** The URL of a page, e.g. `p => `/posts?page=${p}``. */
  href: (page: number) => string
  /** Names the `<nav>` (default: "Pagination"). */
  label?: string | undefined
  /** Pages kept on each side of the current one (default 1). */
  siblings?: number | undefined
  class?: string | undefined
}

/** The numbers to show, with `null` for a gap: the first, the last and the neighbours of `page`; a gap of one page shows that page. */
export function pageWindow(page: number, pageCount: number, siblings: number): Array<number | null> {
  const shown = new Set([1, pageCount])
  for (let p = page - siblings; p <= page + siblings; p++) {
    if (p >= 1 && p <= pageCount)
      shown.add(p)
  }
  const out: Array<number | null> = []
  let last = 0
  for (const p of [...shown].sort((a, b) => a - b)) {
    if (p === last + 2)
      out.push(last + 1)
    else if (p > last + 2)
      out.push(null)
    out.push(p)
    last = p
  }
  return out
}

export function Pagination(props: PaginationProps) {
  const labels = paginationLabels()
  const count = Math.max(1, Math.floor(props.pageCount))
  if (count === 1)
    return <></>
  const page = Math.min(Math.max(Math.round(props.page) || 1, 1), count)
  const step = (target: number, rel: string, text: string, mark: string) => (
    <li>
      {target < 1 || target > count
        ? <span data-part="step" aria-disabled="true"><span aria-hidden="true">{mark}</span> {text}</span>
        : <a data-part="step" href={props.href(target)} rel={rel}><span aria-hidden="true">{mark}</span> {text}</a>}
    </li>
  )
  return (
    <nav data-ui="pagination" class={props.class} aria-label={props.label ?? labels.label}>
      <ul>
        {step(page - 1, 'prev', labels.previous, '‹')}
        {pageWindow(page, count, Math.max(0, Math.floor(props.siblings ?? 1))).map(p => (
          <li>
            {p === null
              ? <span data-part="gap" aria-hidden="true">…</span>
              : <a href={props.href(p)} aria-label={labels.page.replace('{page}', String(p))} aria-current={p === page ? 'page' : undefined}>{p}</a>}
          </li>
        ))}
        {step(page + 1, 'next', labels.next, '›')}
      </ul>
    </nav>
  )
}
