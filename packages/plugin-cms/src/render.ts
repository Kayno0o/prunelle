// RGAA-accessible HTML document and schema-driven form renderer for @prunellejs/cms.

import type { ContentCollectionDescriptor, ContentCollectionEntrySummary } from 'prunelle/config'
import type { CmsField } from './schema'
import { esc, escAttr } from 'prunelle/server'
import { formatTagsInput, serializeFrontmatterYaml } from './form-data'

export interface CollectionCardView {
  readonly name: string
  readonly entryCount: number
  readonly editable: boolean
  readonly localized: boolean
  readonly defaultLocale: string
  readonly hasSchema: boolean
}

export interface EditorViewModel {
  readonly basePath: string
  readonly collection: ContentCollectionDescriptor
  readonly mode: 'new' | 'edit'
  readonly slug: string
  readonly locale?: string | undefined
  readonly fields?: readonly CmsField[] | undefined
  readonly data: Record<string, unknown>
  readonly rawFrontmatterYaml?: string | undefined
  readonly body: string
  readonly errors: Readonly<Record<string, string>>
  readonly formError?: string | undefined
  readonly saved?: boolean | undefined
  readonly schemaWarning?: string | undefined
}

export function fieldDomId(name: string): string {
  return `cms-f-${name.replace(/[^a-zA-Z0-9_-]/g, '_')}`
}

export function encodeSlugPath(slug: string): string {
  return slug.split('/').map(seg => encodeURIComponent(seg)).join('/')
}

export function localeQueryString(locale: string | undefined, extra?: string): string {
  const parts: string[] = []
  if (locale !== undefined && locale.length > 0)
    parts.push(`locale=${encodeURIComponent(locale)}`)
  if (extra !== undefined && extra.length > 0)
    parts.push(extra)
  return parts.length > 0 ? `?${parts.join('&')}` : ''
}

function renderDocument(options: {
  basePath: string
  title: string
  breadcrumb: string
  content: string
  includeScript?: boolean | undefined
}): string {
  const cssHref = `${options.basePath}/_assets/cms.css`
  const jsTag = options.includeScript
    ? `<script src="${escAttr(`${options.basePath}/_assets/cms.js`)}" defer></script>`
    : ''
  return `<!DOCTYPE html>
<html lang="en" data-pru-cms>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(options.title)} — Prunelle CMS</title>
<link rel="stylesheet" href="${escAttr(cssHref)}">
${jsTag}
</head>
<body>
<a class="cms-skip" href="#main">Skip to main content</a>
<header class="cms-header">
  <div class="cms-header-inner">
    <a class="cms-brand" href="${escAttr(options.basePath)}"><span class="cms-eye" aria-hidden="true"><i></i></span>Prunelle CMS <span data-ui="badge">dev</span></a>
    <nav class="cms-nav" aria-label="CMS navigation">${options.breadcrumb}</nav>
  </div>
</header>
<main id="main" class="cms-main" tabindex="-1">
${options.content}
</main>
</body>
</html>`
}

/** Renders the root collection index page (`GET /_pru/cms`). */
export function renderCollectionsPage(
  basePath: string,
  collections: readonly CollectionCardView[],
  missingService: boolean,
): string {
  let body: string
  if (missingService) {
    body = `<div class="cms-page-head"><h1>Collections</h1></div>
<div data-ui="notice" data-tone="error" role="alert">
  <strong>No content service registered.</strong> Add <code>content()</code> from <code>@prunellejs/content</code> to <code>prunelle.config.ts</code>.
</div>`
  }
  else if (collections.length === 0) {
    body = `<div class="cms-page-head"><h1>Collections</h1></div>
<div data-ui="notice" role="status">
  No collections discovered yet. Define a collection with <code>defineCollection()</code> and register <code>content()</code> in <code>prunelle.config.ts</code>.
</div>`
  }
  else {
    const cards = collections.map((col) => {
      const colHref = `${basePath}/${encodeURIComponent(col.name)}`
      const newHref = `${colHref}/new`
      const badges = [
        `<span data-ui="badge">${col.entryCount} ${col.entryCount === 1 ? 'entry' : 'entries'}</span>`,
        ...(col.localized ? [`<span data-ui="badge">localized (${esc(col.defaultLocale)})</span>`] : []),
        ...(!col.editable ? [`<span data-ui="badge">read-only</span>`] : []),
      ].join(' ')
      const newLink = col.editable
        ? `<a data-ui="button" data-variant="primary" data-size="sm" href="${escAttr(newHref)}">+ New entry</a>`
        : ''
      return `<article data-ui="card">
  <div class="cms-card-head">
    <h2><a href="${escAttr(colHref)}">${esc(col.name)}</a></h2>
  </div>
  <div class="cms-locales">${badges}</div>
  <div class="cms-card-actions">
    <a data-ui="button" data-size="sm" href="${escAttr(colHref)}">Browse entries</a>
    ${newLink}
  </div>
</article>`
    }).join('\n')
    body = `<div class="cms-page-head"><h1>Collections</h1><p class="cms-muted">${collections.length} ${collections.length === 1 ? 'collection' : 'collections'}</p></div>
<section class="cms-grid" aria-label="Content collections">${cards}</section>`
  }

  return renderDocument({
    basePath,
    title: 'Collections',
    breadcrumb: `<a href="${escAttr(basePath)}" aria-current="page">Collections</a>`,
    content: body,
  })
}

function entryDisplayTitle(entry: ContentCollectionEntrySummary): string {
  const title = entry.data.title ?? entry.data.name
  return typeof title === 'string' && title.trim().length > 0 ? title : entry.slug
}

function entryDisplayDate(entry: ContentCollectionEntrySummary): string {
  const raw = entry.data.date ?? entry.data.publishedAt ?? entry.data.updatedAt
  if (raw instanceof Date)
    return raw.toISOString().slice(0, 10)
  return typeof raw === 'string' ? raw : ''
}

/** Renders the entries list page for a collection (`GET /_pru/cms/:collection`). */
export function renderEntriesPage(options: {
  basePath: string
  collection: ContentCollectionDescriptor
  entries: readonly ContentCollectionEntrySummary[]
  activeLocale?: string | undefined
  locales: readonly string[]
  query: string
}): string {
  const { basePath, collection, entries, activeLocale, locales, query } = options
  const colHref = `${basePath}/${encodeURIComponent(collection.name)}`
  const editable = collection.dir !== undefined
  const newHref = `${colHref}/new${localeQueryString(activeLocale)}`

  const localeNav = collection.localized
    ? `<nav class="cms-locales" aria-label="Locales">
        <span class="cms-muted">Locale:</span>
        ${locales.map((loc) => {
          const href = `${colHref}${localeQueryString(loc, query ? `q=${encodeURIComponent(query)}` : undefined)}`
          const isCurrent = loc === activeLocale
          return `<a data-ui="button" data-size="sm"${isCurrent ? ' data-variant="primary" aria-current="true"' : ''} href="${escAttr(href)}">${esc(loc)}</a>`
        }).join('')}
      </nav>`
    : ''

  const searchForm = `<form class="cms-search" method="get" action="${escAttr(colHref)}" role="search">
  ${activeLocale !== undefined ? `<input type="hidden" name="locale" value="${escAttr(activeLocale)}">` : ''}
  <label for="cms-q" class="cms-muted">Filter</label>
  <input id="cms-q" type="search" name="q" value="${escAttr(query)}" placeholder="Search title or slug">
  <button type="submit" data-ui="button" data-size="sm">Search</button>
  ${query ? `<a data-ui="button" data-size="sm" href="${escAttr(`${colHref}${localeQueryString(activeLocale)}`)}">Clear</a>` : ''}
</form>`

  const rows = entries.map((entry) => {
    const editHref = `${colHref}/${encodeSlugPath(entry.slug)}${localeQueryString(activeLocale)}`
    const draftBadge = entry.data.draft === true ? ' <span data-ui="badge">draft</span>' : ''
    const dateText = entryDisplayDate(entry)
    return `<tr>
  <td><a href="${escAttr(editHref)}">${esc(entryDisplayTitle(entry))}</a>${draftBadge}</td>
  <td><code>${esc(entry.slug)}</code></td>
  <td>${dateText ? esc(dateText) : '<span class="cms-muted">—</span>'}</td>
  <td><a data-ui="button" data-size="sm" href="${escAttr(editHref)}">${editable ? 'Edit' : 'View'}</a></td>
</tr>`
  }).join('\n')

  const tableHtml = entries.length === 0
    ? `<div data-ui="notice" role="status">${query ? `No entries matching "${esc(query)}".` : 'No entries in this collection yet.'}</div>`
    : `<table class="cms-table">
  <thead>
    <tr><th scope="col">Title</th><th scope="col">Slug</th><th scope="col">Date</th><th scope="col">Action</th></tr>
  </thead>
  <tbody>${rows}</tbody>
</table>`

  const readOnlyNotice = !editable
    ? `<div data-ui="notice" role="status">This collection is loader-backed and read-only in the dev CMS.</div>`
    : ''

  const content = `<div class="cms-page-head">
  <div>
    <h1>${esc(collection.name)}</h1>
    <p class="cms-muted">${entries.length} ${entries.length === 1 ? 'entry' : 'entries'}${activeLocale ? ` · locale ${esc(activeLocale)}` : ''}</p>
  </div>
  ${editable ? `<a data-ui="button" data-variant="primary" href="${escAttr(newHref)}">+ New entry</a>` : ''}
</div>
${readOnlyNotice}
<div class="cms-toolbar">${localeNav}${searchForm}</div>
${tableHtml}`

  return renderDocument({
    basePath,
    title: collection.name,
    breadcrumb: `<a href="${escAttr(basePath)}">Collections</a> <span aria-hidden="true">/</span> <a href="${escAttr(colHref)}" aria-current="page">${esc(collection.name)}</a>`,
    content,
  })
}

function formatInputValue(field: CmsField, value: unknown): string {
  if (value === undefined || value === null)
    return ''
  if (value instanceof Date) {
    if (field.kind === 'date')
      return value.toISOString().slice(0, 10)
    if (field.kind === 'datetime')
      return value.toISOString().slice(0, 16)
    return value.toISOString()
  }
  if (field.kind === 'tags')
    return formatTagsInput(value)
  if (field.kind === 'date' && typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value))
    return value.slice(0, 10)
  if (field.kind === 'datetime' && typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value))
    return value.slice(0, 16)
  return String(value)
}

function describedByAttr(id: string, hasHint: boolean, hasError: boolean): string {
  const ids: string[] = []
  if (hasHint)
    ids.push(`${id}-hint`)
  if (hasError)
    ids.push(`${id}-err`)
  return ids.length > 0 ? ` aria-describedby="${escAttr(ids.join(' '))}"` : ''
}

function renderFieldMeta(id: string, hint: string | undefined, error: string | undefined): string {
  const hintHtml = hint !== undefined ? `<p id="${escAttr(`${id}-hint`)}" class="cms-hint">${esc(hint)}</p>` : ''
  const errHtml = error !== undefined ? `<p id="${escAttr(`${id}-err`)}" class="cms-error" role="alert">${esc(error)}</p>` : ''
  return `${hintHtml}${errHtml}`
}

function renderSwitchField(
  field: CmsField,
  name: string,
  value: unknown,
  error: string | undefined,
  disabled: boolean,
): string {
  const id = fieldDomId(name)
  const checked = value === true
  const invalidAttr = error !== undefined ? ' aria-invalid="true"' : ''
  const descAttr = describedByAttr(id, field.description !== undefined, error !== undefined)
  const disAttr = disabled ? ' disabled' : ''
  return `<div data-ui="field">
  <label data-ui="switch" for="${escAttr(id)}">
    <input type="checkbox" role="switch" id="${escAttr(id)}" name="${escAttr(name)}" value="true"${checked ? ' checked' : ''}${invalidAttr}${descAttr}${disAttr}>
    <span data-part="track" aria-hidden="true"></span>
    <span>${esc(field.label)}</span>
  </label>
  ${renderFieldMeta(id, field.description, error)}
</div>`
}

function renderEnumField(
  field: CmsField,
  name: string,
  value: unknown,
  error: string | undefined,
  disabled: boolean,
): string {
  const id = fieldDomId(name)
  const current = value === undefined || value === null ? '' : String(value)
  const invalidAttr = error !== undefined ? ' aria-invalid="true"' : ''
  const descAttr = describedByAttr(id, field.description !== undefined, error !== undefined)
  const reqAttr = field.required ? ' required' : ''
  const disAttr = disabled ? ' disabled' : ''
  const emptyOption = !field.required ? `<option value=""${current === '' ? ' selected' : ''}>— Select —</option>` : ''
  const optionsHtml = (field.options ?? []).map((opt) => {
    const str = String(opt)
    return `<option value="${escAttr(str)}"${str === current ? ' selected' : ''}>${esc(str)}</option>`
  }).join('')
  return `<div data-ui="field">
  <label for="${escAttr(id)}">${esc(field.label)}${field.required ? '<span class="cms-req" aria-hidden="true">*</span>' : ''}</label>
  <select id="${escAttr(id)}" name="${escAttr(name)}"${reqAttr}${invalidAttr}${descAttr}${disAttr}>${emptyOption}${optionsHtml}</select>
  ${renderFieldMeta(id, field.description, error)}
</div>`
}

function scalarInputType(kind: CmsField['kind']): string {
  if (kind === 'date')
    return 'date'
  if (kind === 'datetime')
    return 'datetime-local'
  if (kind === 'email')
    return 'email'
  if (kind === 'url')
    return 'url'
  if (kind === 'number' || kind === 'integer')
    return 'number'
  return 'text'
}

function renderScalarField(
  field: CmsField,
  name: string,
  value: unknown,
  error: string | undefined,
  disabled: boolean,
): string {
  const id = fieldDomId(name)
  const valStr = formatInputValue(field, value)
  const hint = field.kind === 'tags'
    ? (field.description ? `${field.description} (comma-separated; quote tags containing commas)` : 'Comma-separated list of tags (quote tags containing commas)')
    : field.description
  const invalidAttr = error !== undefined ? ' aria-invalid="true"' : ''
  const descAttr = describedByAttr(id, hint !== undefined, error !== undefined)
  const reqAttr = field.required ? ' required' : ''
  const disAttr = disabled ? ' disabled' : ''

  let control: string
  if (field.kind === 'textarea') {
    control = `<textarea id="${escAttr(id)}" name="${escAttr(name)}"${reqAttr}${invalidAttr}${descAttr}${disAttr}>${esc(valStr)}</textarea>`
  }
  else {
    const type = scalarInputType(field.kind)
    const attrs: string[] = [
      `type="${type}"`,
      `id="${escAttr(id)}"`,
      `name="${escAttr(name)}"`,
      `value="${escAttr(valStr)}"`,
    ]
    if (field.min !== undefined)
      attrs.push(`min="${escAttr(String(field.min))}"`)
    if (field.max !== undefined)
      attrs.push(`max="${escAttr(String(field.max))}"`)
    if (field.step !== undefined)
      attrs.push(`step="${escAttr(field.step)}"`)
    if (field.minLength !== undefined)
      attrs.push(`minlength="${escAttr(String(field.minLength))}"`)
    if (field.maxLength !== undefined)
      attrs.push(`maxlength="${escAttr(String(field.maxLength))}"`)
    if (field.pattern !== undefined)
      attrs.push(`pattern="${escAttr(field.pattern)}"`)
    control = `<input ${attrs.join(' ')}${reqAttr}${invalidAttr}${descAttr}${disAttr}>`
  }

  return `<div data-ui="field">
  <label for="${escAttr(id)}">${esc(field.label)}${field.required ? '<span class="cms-req" aria-hidden="true">*</span>' : ''}</label>
  ${control}
  ${renderFieldMeta(id, hint, error)}
</div>`
}

function renderObjectField(
  field: CmsField,
  name: string,
  value: unknown,
  errors: Readonly<Record<string, string>>,
  disabled: boolean,
): string {
  const record = value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
  const err = errors[name]
  const id = fieldDomId(name)
  const children = (field.fields ?? [])
    .map(child => renderField(child, `${name}.${child.key}`, record[child.key], errors, disabled))
    .join('\n')
  return `<fieldset class="cms-fieldset" id="${escAttr(id)}">
  <legend>${esc(field.label)}${field.required ? '<span class="cms-req" aria-hidden="true">*</span>' : ''}</legend>
  ${renderFieldMeta(id, field.description, err)}
  ${children}
</fieldset>`
}

function renderObjectArrayField(
  field: CmsField,
  name: string,
  value: unknown,
  errors: Readonly<Record<string, string>>,
  disabled: boolean,
): string {
  const rows = Array.isArray(value) ? value : []
  const err = errors[name]
  const id = fieldDomId(name)
  const rowsHtml = rows.map((rowVal, idx) => {
    const rowRecord = rowVal !== null && typeof rowVal === 'object' && !Array.isArray(rowVal)
      ? (rowVal as Record<string, unknown>)
      : {}
    const rowFields = (field.fields ?? [])
      .map(child => renderField(child, `${name}[${idx}].${child.key}`, rowRecord[child.key], errors, disabled))
      .join('\n')
    const controls = !disabled
      ? `<div class="cms-row-controls">
          <button type="submit" formnovalidate data-ui="button" data-size="sm" data-cms-row-move="up" name="__cms_action" value="${escAttr(`up:${name}:${idx}`)}"${idx === 0 ? ' disabled' : ''} aria-label="${escAttr(`Move ${field.label} row ${idx + 1} up`)}">Move up</button>
          <button type="submit" formnovalidate data-ui="button" data-size="sm" data-cms-row-move="down" name="__cms_action" value="${escAttr(`down:${name}:${idx}`)}"${idx === rows.length - 1 ? ' disabled' : ''} aria-label="${escAttr(`Move ${field.label} row ${idx + 1} down`)}">Move down</button>
          <button type="submit" formnovalidate data-ui="button" data-variant="danger" data-size="sm" name="__cms_action" value="${escAttr(`remove:${name}:${idx}`)}" aria-label="${escAttr(`Remove ${field.label} row ${idx + 1}`)}">Remove</button>
        </div>`
      : ''
    return `<div class="cms-row" data-cms-row>
  <div class="cms-row-head">
    <strong data-cms-row-title>Row ${idx + 1}</strong>
    ${controls}
  </div>
  ${rowFields}
</div>`
  }).join('\n')

  const addButton = !disabled
    ? `<div><button type="submit" formnovalidate data-ui="button" data-size="sm" name="__cms_action" value="${escAttr(`add:${name}`)}">+ Add ${esc(field.label)} row</button></div>`
    : ''

  return `<fieldset class="cms-fieldset" id="${escAttr(id)}" data-cms-rows="${escAttr(name)}">
  <legend>${esc(field.label)}${field.required ? '<span class="cms-req" aria-hidden="true">*</span>' : ''}</legend>
  <input type="hidden" name="${escAttr(`__rows:${name}`)}" value="${rows.length}">
  ${renderFieldMeta(id, field.description, err)}
  ${rowsHtml}
  ${addButton}
</fieldset>`
}

function renderField(
  field: CmsField,
  name: string,
  value: unknown,
  errors: Readonly<Record<string, string>>,
  disabled: boolean,
): string {
  const error = errors[name]
  if (field.kind === 'boolean')
    return renderSwitchField(field, name, value, error, disabled)
  if (field.kind === 'enum')
    return renderEnumField(field, name, value, error, disabled)
  if (field.kind === 'object')
    return renderObjectField(field, name, value, errors, disabled)
  if (field.kind === 'object-array')
    return renderObjectArrayField(field, name, value, errors, disabled)
  return renderScalarField(field, name, value, error, disabled)
}

function renderErrorSummary(errors: Readonly<Record<string, string>>, formError: string | undefined): string {
  const entries = Object.entries(errors)
  if (entries.length === 0 && formError === undefined)
    return ''
  const items = entries.map(([key, msg]) => {
    const label = key === '' ? 'Frontmatter' : key
    const link = key === '' ? esc(msg) : `<a href="#${escAttr(fieldDomId(key))}">${esc(label)}</a>: ${esc(msg)}`
    return `<li>${link}</li>`
  }).join('')
  return `<div data-ui="notice" data-tone="error" role="alert">
  <strong>Please fix the following errors:</strong>
  ${formError !== undefined ? `<p>${esc(formError)}</p>` : ''}
  ${items.length > 0 ? `<ul>${items}</ul>` : ''}
</div>`
}

function renderMarkdownEditor(basePath: string, body: string, disabled: boolean): string {
  const previewUrl = `${basePath}/_preview`
  return `<section data-ui="card" data-cms-md-editor data-preview-url="${escAttr(previewUrl)}">
  <div class="cms-md-bar">
    <label for="cms-f-__body"><strong>Markdown body</strong></label>
    <button type="button" data-ui="button" data-size="sm" data-cms-md-toggle aria-pressed="false" hidden>Live preview</button>
  </div>
  <div class="cms-md-split" data-preview-open="false">
    <div data-ui="field">
      <textarea id="cms-f-__body" class="cms-md-input" name="__body"${disabled ? ' disabled' : ''}>${esc(body)}</textarea>
    </div>
    <div class="cms-md-preview" data-cms-md-preview aria-label="Markdown preview" hidden></div>
  </div>
</section>`
}

/** Renders the create or edit entry page (`GET/POST /_pru/cms/:collection/new` and `/:collection/*slug`). */
export function renderEditorPage(vm: EditorViewModel): string {
  const { basePath, collection, mode, slug, locale, fields, data, body, errors, formError, saved, schemaWarning } = vm
  const editable = collection.dir !== undefined
  const colHref = `${basePath}/${encodeURIComponent(collection.name)}`
  const listHref = `${colHref}${localeQueryString(locale)}`
  const actionUrl = mode === 'new'
    ? `${colHref}/new${localeQueryString(locale)}`
    : `${colHref}/${encodeSlugPath(slug)}${localeQueryString(locale)}`

  const heading = mode === 'new' ? `New ${collection.name} entry` : `Edit ${slug}`
  const savedNotice = saved
    ? `<div data-ui="notice" data-tone="success" role="status">Saved to working tree.</div>`
    : ''
  const schemaNotice = schemaWarning !== undefined
    ? `<div data-ui="notice" role="status">${esc(schemaWarning)}</div>`
    : ''
  const errorSummary = renderErrorSummary(errors, formError)

  const slugError = errors.__slug
  const slugField = mode === 'new'
    ? `<div data-ui="field">
        <label for="cms-f-__slug">Slug<span class="cms-req" aria-hidden="true">*</span></label>
        <input type="text" id="cms-f-__slug" name="__slug" value="${escAttr(slug)}" required placeholder="my-new-entry"${slugError !== undefined ? ' aria-invalid="true"' : ''}${describedByAttr('cms-f-__slug', true, slugError !== undefined)}${!editable ? ' disabled' : ''}>
        ${renderFieldMeta('cms-f-__slug', 'File path relative to the collection directory (without .md).', slugError)}
      </div>`
    : ''

  const localeInput = locale !== undefined
    ? `<input type="hidden" name="__locale" value="${escAttr(locale)}">`
    : ''

  let frontmatterSection: string
  if (fields !== undefined) {
    const renderedFields = fields
      .map(f => renderField(f, f.key, data[f.key], errors, !editable))
      .join('\n')
    frontmatterSection = `<section data-ui="card" aria-label="Frontmatter fields">
  <h2>Frontmatter</h2>
  <div class="cms-form">${slugField}${renderedFields}</div>
</section>`
  }
  else {
    const yamlText = vm.rawFrontmatterYaml ?? serializeFrontmatterYaml(data)
    const yamlErr = errors.__frontmatter_yaml
    frontmatterSection = `<section data-ui="card" aria-label="Frontmatter YAML">
  <h2>Frontmatter (YAML)</h2>
  <div class="cms-form">
    ${slugField}
    <div data-ui="field">
      <label for="cms-f-__frontmatter_yaml">YAML fields</label>
      <textarea id="cms-f-__frontmatter_yaml" class="cms-md-input" name="__frontmatter_yaml"${yamlErr !== undefined ? ' aria-invalid="true"' : ''}${describedByAttr('cms-f-__frontmatter_yaml', true, yamlErr !== undefined)}${!editable ? ' disabled' : ''}>${esc(yamlText)}</textarea>
      ${renderFieldMeta('cms-f-__frontmatter_yaml', 'No JSON Schema detected for this collection; edit raw YAML frontmatter.', yamlErr)}
    </div>
  </div>
</section>`
  }

  const submitRow = editable
    ? `<div class="cms-actions">
        <button type="submit" data-ui="button" data-variant="primary">${mode === 'new' ? 'Create entry' : 'Save changes'}</button>
        <a data-ui="button" href="${escAttr(listHref)}">Cancel</a>
      </div>`
    : `<div class="cms-actions"><a data-ui="button" href="${escAttr(listHref)}">Back to list</a></div>`

  const content = `<div class="cms-page-head">
  <div>
    <h1>${esc(heading)}</h1>
    ${locale !== undefined ? `<p class="cms-muted">Locale: <code>${esc(locale)}</code></p>` : ''}
  </div>
  <a data-ui="button" data-size="sm" href="${escAttr(listHref)}">← Back to ${esc(collection.name)}</a>
</div>
${savedNotice}
${schemaNotice}
${errorSummary}
<form class="cms-form" method="post" action="${escAttr(actionUrl)}" novalidate>
  ${localeInput}
  ${frontmatterSection}
  ${renderMarkdownEditor(basePath, body, !editable)}
  ${submitRow}
</form>`

  const currentCrumb = mode === 'new' ? 'New entry' : slug
  return renderDocument({
    basePath,
    title: `${heading} · ${collection.name}`,
    breadcrumb: `<a href="${escAttr(basePath)}">Collections</a> <span aria-hidden="true">/</span> <a href="${escAttr(colHref)}">${esc(collection.name)}</a> <span aria-hidden="true">/</span> <span aria-current="page">${esc(currentCrumb)}</span>`,
    content,
    includeScript: true,
  })
}
