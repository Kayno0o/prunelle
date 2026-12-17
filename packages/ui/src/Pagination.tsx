/** @jsxImportSource prunelle */
// Page navigation: plain `<a href>` links ship 0 B of JS; `onPageChange` renders island buttons or intercepts primary link clicks.

import { paginationLabels } from './labels/pagination'

interface PaginationBaseProps {
  /** The current page, from 1; clamped into range so a hand-typed `?page=99` still renders. */
  page: number
  pageCount: number
  /** Names the `<nav>` (default: "Pagination"). */
  label?: string | undefined
  /** Pages kept on each side of the current one (default 1). */
  siblings?: number | undefined
  class?: string | undefined
}

export type PaginationProps =
  | (PaginationBaseProps & {
      /** The URL of a page, e.g. `p => `/posts?page=${p}``. */
      href: (page: number) => string
      /** Optional callback invoked inside an island on primary click (preventing default navigation). */
      onPageChange?: ((page: number) => void) | undefined
    })
  | (PaginationBaseProps & {
      href?: ((page: number) => string) | undefined
      /** Callback invoked inside an island when a page or step button is clicked. */
      onPageChange: (page: number) => void
    })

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

function pageClickProps(
  target: number,
  onPageChange: ((page: number) => void) | undefined,
  isLink: boolean,
): Record<string, unknown> {
  if (onPageChange === undefined)
    return {}
  return {
    onClick(e: MouseEvent) {
      if (isLink && (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0))
        return
      if (isLink)
        e.preventDefault()
      onPageChange(target)
    },
  }
}

export function Pagination(props: PaginationProps) {
  const labels = paginationLabels()
  const count = () => Math.max(1, Math.floor(props.pageCount))
  const page = () => Math.min(Math.max(Math.round(props.page) || 1, 1), count())
  const pages = () => pageWindow(page(), count(), Math.max(0, Math.floor(props.siblings ?? 1)))

  const renderStep = (target: number, rel: string, text: string, mark: string) => {
    if (target < 1 || target > count()) {
      return props.href === undefined
        ? <button type="button" data-part="step" disabled aria-disabled="true"><span aria-hidden="true">{mark}</span> {text}</button>
        : <span data-part="step" aria-disabled="true"><span aria-hidden="true">{mark}</span> {text}</span>
    }
    return props.href !== undefined
      ? <a data-part="step" href={props.href(target)} rel={rel} {...pageClickProps(target, props.onPageChange, true)}><span aria-hidden="true">{mark}</span> {text}</a>
      : <button type="button" data-part="step" {...pageClickProps(target, props.onPageChange, false)}><span aria-hidden="true">{mark}</span> {text}</button>
  }

  return (
    <>
      {count() > 1 && (
        <nav data-ui="pagination" class={props.class} aria-label={props.label ?? labels.label}>
          <ul>
            <li>{renderStep(page() - 1, 'prev', labels.previous, '‹')}</li>
            {pages().map(p => (
              <li>
                {p === null
                  ? <span data-part="gap" aria-hidden="true">…</span>
                  : props.href !== undefined
                    ? <a href={props.href(p)} aria-label={labels.page.replace('{page}', String(p))} aria-current={p === page() ? 'page' : undefined} {...pageClickProps(p, props.onPageChange, true)}>{p}</a>
                    : <button type="button" aria-label={labels.page.replace('{page}', String(p))} aria-current={p === page() ? 'page' : undefined} {...pageClickProps(p, props.onPageChange, false)}>{p}</button>}
              </li>
            ))}
            <li>{renderStep(page() + 1, 'next', labels.next, '›')}</li>
          </ul>
        </nav>
      )}
    </>
  )
}
