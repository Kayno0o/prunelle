// Accessible zero-JS HTML search page rendered by `GET /search`.

import type { SearchHit, SearchPageLabels } from './types'
import { esc, escAttr } from 'prunelle/server'
import { renderHighlightedHtml } from './engine'

interface ResolvedSearchLabels {
  title: string
  heading: string
  inputLabel: string
  placeholder: string
  submit: string
  emptyPrompt: string
  noResults: string
  oneResult: string
  manyResults: string
}

const EN_LABELS: ResolvedSearchLabels = {
  title: 'Search',
  heading: 'Search',
  inputLabel: 'Search this site',
  placeholder: 'Type keywords…',
  submit: 'Search',
  emptyPrompt: 'Enter a keyword above to search the site.',
  noResults: 'No results for “%q”.',
  oneResult: '1 result for “%q”.',
  manyResults: '%n results for “%q”.',
}

const FR_LABELS: ResolvedSearchLabels = {
  title: 'Recherche',
  heading: 'Recherche',
  inputLabel: 'Rechercher sur le site',
  placeholder: 'Saisissez un mot-clé…',
  submit: 'Rechercher',
  emptyPrompt: 'Saisissez un mot-clé ci-dessus pour rechercher sur le site.',
  noResults: 'Aucun résultat pour « %q ».',
  oneResult: '1 résultat pour « %q ».',
  manyResults: '%n résultats pour « %q ».',
}

const SEARCH_PAGE_CSS = [
  // `--field` is the search field's edge, kept at 3:1 against the page; `--border` only separates results.
  ':root{color-scheme:light dark;--bg:#fff;--fg:#111827;--muted:#4b5563;--border:#d1d5db;--field:#6b7280;--accent:#1d4ed8;--on-accent:#fff;--mark-bg:#fef08a;--mark-fg:#111827}',
  '@media (prefers-color-scheme:dark){:root{--bg:#0f172a;--fg:#f1f5f9;--muted:#94a3b8;--border:#334155;--field:#64748b;--accent:#60a5fa;--on-accent:#0f172a;--mark-bg:#854d0e;--mark-fg:#fef9c3}}',
  '*{box-sizing:border-box}body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Noto Sans","Helvetica Neue",Arial,sans-serif;background:var(--bg);color:var(--fg);line-height:1.55}',
  'main{max-width:46rem;margin:2.5rem auto;padding:0 1.25rem}h1{margin:0 0 1.25rem;font-size:1.75rem;line-height:1.2}',
  'form{display:flex;flex-wrap:wrap;gap:.5rem;margin-bottom:1.25rem}label{flex-basis:100%;font-weight:600}',
  'input[type=search]{flex:1 1 16rem;padding:.6rem .85rem;font:inherit;color:var(--fg);background:var(--bg);border:1px solid var(--field);border-radius:.45rem}',
  'button[type=submit]{padding:.6rem 1.1rem;font:inherit;font-weight:600;color:var(--on-accent);background:var(--accent);border:0;border-radius:.45rem;cursor:pointer}',
  '.status{margin:0 0 1.25rem;color:var(--muted);font-size:.95rem}ol{list-style:none;margin:0;padding:0;display:grid;gap:1.1rem}',
  'li{padding-bottom:1.1rem;border-bottom:1px solid var(--border)}li h2{margin:0;font-size:1.1rem}li h2 a{display:inline-block;padding-block:.5rem;min-block-size:2.75rem;color:var(--accent);text-decoration:none}li h2 a:hover{text-decoration:underline}',
  '.url{margin:0 0 .35rem;font-size:.82rem;color:var(--muted);word-break:break-all}.excerpt{margin:0;font-size:.95rem}',
  'mark{background:var(--mark-bg);color:var(--mark-fg);padding:0 .15em;border-radius:.2em}',
].join('')

function isLocaleLabelMap(labels: SearchPageLabels | Record<string, SearchPageLabels>): labels is Record<string, SearchPageLabels> {
  const knownKeys = new Set(['title', 'heading', 'inputLabel', 'placeholder', 'submit', 'emptyPrompt', 'noResults', 'oneResult', 'manyResults'])
  return Object.keys(labels).some(k => !knownKeys.has(k))
}

function resolveLabels(locale: string, custom: SearchPageLabels | Record<string, SearchPageLabels> | undefined): ResolvedSearchLabels {
  const primary = locale.toLowerCase().split('-')[0] ?? 'en'
  const base = primary === 'fr' ? FR_LABELS : EN_LABELS
  if (custom === undefined)
    return base
  const override = isLocaleLabelMap(custom) ? (custom[locale] ?? custom[primary]) : custom
  if (override === undefined)
    return base
  return {
    title: override.title ?? base.title,
    heading: override.heading ?? base.heading,
    inputLabel: override.inputLabel ?? base.inputLabel,
    placeholder: override.placeholder ?? base.placeholder,
    submit: override.submit ?? base.submit,
    emptyPrompt: override.emptyPrompt ?? base.emptyPrompt,
    noResults: override.noResults ?? base.noResults,
    oneResult: override.oneResult ?? base.oneResult,
    manyResults: override.manyResults ?? base.manyResults,
  }
}

function formatStatus(labels: ResolvedSearchLabels, query: string, count: number): string {
  if (query.length === 0)
    return labels.emptyPrompt
  if (count === 0)
    return labels.noResults.replace('%q', () => query)
  if (count === 1)
    return labels.oneResult.replace('%q', () => query)
  return labels.manyResults.replace('%n', () => String(count)).replace('%q', () => query)
}

export interface RenderSearchPageOptions {
  action: string
  query: string
  locale: string
  hits: readonly SearchHit[]
  explicitLocale?: string | undefined
  labels?: SearchPageLabels | Record<string, SearchPageLabels> | undefined
}

/** Renders a complete, accessible, zero-JS HTML5 search page with `<form method="get">` and `<mark>`-highlighted hits. */
export function renderSearchPage(options: RenderSearchPageOptions): string {
  const query = options.query.trim()
  const labels = resolveLabels(options.locale, options.labels)
  const pageTitle = query.length > 0 ? `${labels.title}: ${query}` : labels.title
  const status = formatStatus(labels, query, options.hits.length)

  const itemsHtml = options.hits.map((hit) => {
    const titleHtml = renderHighlightedHtml(hit.title, query, hit.locale)
    const excerptHtml = hit.excerpt.length > 0 ? `<p class="excerpt">${renderHighlightedHtml(hit.excerpt, query, hit.locale)}</p>` : ''
    return `<li><h2><a href="${escAttr(hit.url)}">${titleHtml}</a></h2><p class="url">${esc(hit.url)}</p>${excerptHtml}</li>`
  }).join('')

  const localeHidden = options.explicitLocale !== undefined
    ? `<input type="hidden" name="locale" value="${escAttr(options.explicitLocale)}">`
    : ''

  return `<!DOCTYPE html><html lang="${escAttr(options.locale)}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>${esc(pageTitle)}</title><style>${SEARCH_PAGE_CSS}</style></head><body><main><h1>${esc(labels.heading)}</h1><form method="get" action="${escAttr(options.action)}" role="search"><label for="pru-search-q">${esc(labels.inputLabel)}</label><input id="pru-search-q" type="search" name="q" value="${escAttr(query)}" placeholder="${escAttr(labels.placeholder)}" autocomplete="off">${localeHidden}<button type="submit">${esc(labels.submit)}</button></form><p class="status" role="status" aria-live="polite">${esc(status)}</p>${itemsHtml.length > 0 ? `<ol role="list">${itemsHtml}</ol>` : ''}</main></body></html>`
}
