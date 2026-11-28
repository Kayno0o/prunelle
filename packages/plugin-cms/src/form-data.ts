// FormData parsing, coercion, no-JS repeatable row actions, YAML serialization, and safe file-path resolution.

import type { ContentCollectionDescriptor } from 'prunelle/config'
import type { CmsField } from './schema'
import { existsSync, lstatSync, readlinkSync, realpathSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { isInside } from 'prunelle/config'

const FORBIDDEN_PATH_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype'])

const SAFE_LOCALE_RE = /^[a-zA-Z0-9_-]{1,32}$/
const SAFE_SLUG_SEG_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/
const YAML_PLAIN_SAFE_RE = /^[a-zA-Z0-9][a-zA-Z0-9 _./@+-]*$/
const YAML_RESERVED_RE = /^(?:true|false|yes|no|on|off|null|~|[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?|0x[0-9a-f]+|0o[0-7]+|\.inf|-\.inf|\.nan)$/i
const MAX_REPEATABLE_ROWS = 500

export interface ParsedRowAction {
  readonly op: 'add' | 'remove' | 'up' | 'down'
  readonly path: string
  readonly index?: number | undefined
}

export interface ResolvedEntryPath {
  readonly ok: true
  readonly filePath: string
  readonly slug: string
  readonly locale?: string | undefined
}

export interface EntryPathError {
  readonly ok: false
  readonly status: 400 | 403
  readonly message: string
}

/** Validates a slug (allowing nested `a/b/c` paths) and rejects traversal, empty segments, and unsafe characters. */
export function validateSlug(raw: string): { ok: true, slug: string } | { ok: false, message: string } {
  const trimmed = raw.trim()
  if (trimmed.length === 0)
    return { ok: false, message: 'Slug is required.' }
  if (trimmed.startsWith('/') || trimmed.endsWith('/') || trimmed.includes('\\') || trimmed.includes('\0'))
    return { ok: false, message: 'Slug contains invalid path characters.' }
  const clean = trimmed.replace(/\.(?:md|markdown)$/i, '')
  const segments = clean.split('/')
  for (const seg of segments) {
    if (seg.length === 0 || seg === '.' || seg === '..' || !SAFE_SLUG_SEG_RE.test(seg))
      return { ok: false, message: `Slug segment "${seg}" is invalid.` }
  }
  return { ok: true, slug: segments.join('/') }
}

/** Validates a locale identifier against safe characters and optional collection allowlist. */
export function validateLocale(
  col: ContentCollectionDescriptor,
  rawLocale: string | undefined,
): { ok: true, locale: string | undefined } | { ok: false, message: string } {
  if (!col.localized)
    return { ok: true, locale: undefined }
  const locale = (rawLocale ?? '').trim() || col.defaultLocale
  if (!SAFE_LOCALE_RE.test(locale))
    return { ok: false, message: `Invalid locale "${locale}".` }
  if (col.locales !== undefined && col.locales.length > 0 && !col.locales.includes(locale))
    return { ok: false, message: `Unknown locale "${locale}" for collection "${col.name}".` }
  return { ok: true, locale }
}

function closestExistingDir(targetPath: string): string {
  let cur = dirname(targetPath)
  while (!existsSync(cur)) {
    const parent = dirname(cur)
    if (parent === cur)
      break
    cur = parent
  }
  return cur
}

function isPathConfined(targetPath: string, baseDir: string, realBase: string, depth = 0): boolean {
  if (depth > 16)
    return false
  const realAncestor = realpathSync(closestExistingDir(targetPath))
  if (!isInside(realBase, realAncestor, { orSame: true }))
    return false

  let cur = targetPath
  while (cur !== baseDir && isInside(baseDir, cur)) {
    try {
      const stat = lstatSync(cur)
      if (stat.isSymbolicLink()) {
        const allowSame = cur !== targetPath
        if (existsSync(cur)) {
          if (!isInside(realBase, realpathSync(cur), { orSame: allowSame }))
            return false
        }
        else {
          const realParent = realpathSync(dirname(cur))
          const linkTarget = resolve(realParent, readlinkSync(cur))
          if (!isInside(realBase, linkTarget, { orSame: allowSame }))
            return false
          if (!isPathConfined(linkTarget, realBase, realBase, depth + 1))
            return false
        }
      }
    }
    catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'ENOTDIR')
        return false
    }
    const parent = dirname(cur)
    if (parent === cur)
      break
    cur = parent
  }
  return true
}

/** Resolves a Markdown file path strictly confined inside `col.dir`, preventing path and symlink traversal. */
export function resolveEntryFilePath(
  col: ContentCollectionDescriptor,
  rawSlug: string,
  rawLocale: string | undefined,
  existingFile?: string | undefined,
): ResolvedEntryPath | EntryPathError {
  if (col.dir === undefined)
    return { ok: false, status: 403, message: `Collection "${col.name}" is read-only (no filesystem directory).` }

  const slugCheck = validateSlug(rawSlug)
  if (!slugCheck.ok)
    return { ok: false, status: 400, message: slugCheck.message }

  const localeCheck = validateLocale(col, rawLocale)
  if (!localeCheck.ok)
    return { ok: false, status: 400, message: localeCheck.message }

  const baseDir = resolve(col.dir)
  const candidate = existingFile !== undefined
    ? resolve(existingFile)
    : resolve(
        baseDir,
        ...(localeCheck.locale !== undefined ? [localeCheck.locale] : []),
        `${slugCheck.slug}.md`,
      )

  if (!isInside(baseDir, candidate))
    return { ok: false, status: 400, message: 'Refused path outside collection directory.' }

  if (existsSync(baseDir)) {
    const realBase = realpathSync(baseDir)
    if (!isPathConfined(candidate, baseDir, realBase))
      return { ok: false, status: 403, message: 'Refused symlink escaping collection directory.' }
  }

  return { ok: true, filePath: candidate, slug: slugCheck.slug, locale: localeCheck.locale }
}

function getStringField(formData: FormData, name: string): string | null {
  const val = formData.get(name)
  return typeof val === 'string' ? val : null
}

function findObjectArrayCount(formData: FormData, fieldName: string): number {
  let count = 0
  const declared = getStringField(formData, `__rows:${fieldName}`)
  if (declared !== null) {
    const parsed = Number.parseInt(declared, 10)
    if (Number.isFinite(parsed) && parsed > 0)
      count = Math.min(parsed, MAX_REPEATABLE_ROWS)
  }
  const prefix = `${fieldName}[`
  for (const key of formData.keys()) {
    if (!key.startsWith(prefix))
      continue
    const closeIdx = key.indexOf(']', prefix.length)
    if (closeIdx === -1)
      continue
    const idx = Number.parseInt(key.slice(prefix.length, closeIdx), 10)
    if (Number.isFinite(idx) && idx >= 0 && idx < MAX_REPEATABLE_ROWS)
      count = Math.max(count, idx + 1)
  }
  return count
}

function parseFieldEntry(formData: FormData, field: CmsField, name: string): { value: unknown, present: boolean } {
  switch (field.kind) {
    case 'boolean': {
      const raw = getStringField(formData, name)
      return { value: raw === 'true' || raw === 'on' || raw === '1', present: raw !== null }
    }
    case 'number':
    case 'integer': {
      const raw = getStringField(formData, name)
      if (raw === null)
        return { value: undefined, present: false }
      const trimmed = raw.trim()
      if (trimmed === '')
        return { value: undefined, present: false }
      const num = Number(trimmed)
      return { value: Number.isFinite(num) ? num : raw, present: true }
    }
    case 'enum': {
      const raw = getStringField(formData, name)
      if (raw === null || (raw === '' && !field.required))
        return { value: undefined, present: false }
      if (raw === '')
        return { value: '', present: false }
      if (field.enumType === 'number') {
        const num = Number(raw)
        return { value: Number.isFinite(num) ? num : raw, present: true }
      }
      return { value: raw, present: true }
    }
    case 'tags': {
      const all = formData.getAll(name).filter((v): v is string => typeof v === 'string')
      if (all.length === 0)
        return { value: undefined, present: false }
      const tags: string[] = []
      for (const chunk of all) {
        for (const item of chunk.split(/[,\r\n]+/)) {
          const clean = item.trim()
          if (clean.length > 0)
            tags.push(clean)
        }
      }
      return { value: tags, present: tags.length > 0 }
    }
    case 'object': {
      const nested: Record<string, unknown> = {}
      let hasAny = false
      for (const child of field.fields ?? []) {
        const entry = parseFieldEntry(formData, child, `${name}.${child.key}`)
        if (entry.value !== undefined)
          nested[child.key] = entry.value
        if (entry.present)
          hasAny = true
      }
      if (hasAny || field.required)
        return { value: nested, present: hasAny }
      return { value: undefined, present: false }
    }
    case 'object-array': {
      const count = findObjectArrayCount(formData, name)
      const rows: Record<string, unknown>[] = []
      for (let i = 0; i < count; i++) {
        const row: Record<string, unknown> = {}
        for (const child of field.fields ?? []) {
          const entry = parseFieldEntry(formData, child, `${name}[${i}].${child.key}`)
          if (entry.value !== undefined)
            row[child.key] = entry.value
        }
        rows.push(row)
      }
      if (rows.length === 0 && !field.required && getStringField(formData, `__rows:${name}`) === null)
        return { value: undefined, present: false }
      return { value: rows, present: rows.length > 0 }
    }
    default: {
      const raw = getStringField(formData, name)
      if (raw === null)
        return { value: undefined, present: false }
      if (raw === '' && !field.required)
        return { value: undefined, present: false }
      return { value: raw, present: raw !== '' }
    }
  }
}

/** Parses submitted FormData into a structured frontmatter object according to `fields`. */
export function parseFormSubmission(formData: FormData, fields: readonly CmsField[]): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const field of fields) {
    const { value } = parseFieldEntry(formData, field, field.key)
    if (value !== undefined)
      out[field.key] = value
  }
  return out
}

/** Parses a `__cms_action` submit button value (`add:<path>`, `remove:<path>:<idx>`, `up:<path>:<idx>`, `down:<path>:<idx>`). */
export function parseRowAction(raw: string | null): ParsedRowAction | undefined {
  if (raw === null || raw.length === 0)
    return undefined
  const parts = raw.split(':')
  const op = parts[0]
  const path = parts[1]
  if (!path)
    return undefined
  if (op === 'add')
    return { op, path }
  if (op === 'remove' || op === 'up' || op === 'down') {
    const idx = Number.parseInt(parts[2] ?? '', 10)
    if (!Number.isFinite(idx) || idx < 0)
      return undefined
    return { op, path, index: idx }
  }
  return undefined
}

function hasForbiddenPathSegment(segments: readonly string[]): boolean {
  return segments.some(seg => FORBIDDEN_PATH_SEGMENTS.has(seg))
}

function getAtPath(obj: Record<string, unknown>, segments: readonly string[]): unknown {
  if (hasForbiddenPathSegment(segments))
    return undefined
  let cur: unknown = obj
  for (const seg of segments) {
    if (cur === null || typeof cur !== 'object' || Array.isArray(cur) || !Object.hasOwn(cur, seg))
      return undefined
    cur = (cur as Record<string, unknown>)[seg]
  }
  return cur
}

function setAtPath(obj: Record<string, unknown>, segments: readonly string[], value: unknown): void {
  if (segments.length === 0 || hasForbiddenPathSegment(segments))
    return
  let cur: Record<string, unknown> = obj
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i]!
    const next = Object.hasOwn(cur, seg) ? cur[seg] : undefined
    if (next === null || typeof next !== 'object' || Array.isArray(next)) {
      const created: Record<string, unknown> = {}
      cur[seg] = created
      cur = created
    }
    else {
      cur = next as Record<string, unknown>
    }
  }
  const last = segments[segments.length - 1]
  if (last !== undefined)
    cur[last] = value
}

/** Applies a no-JS repeatable row action (`add`, `remove`, `up`, `down`) to parsed form data. */
export function applyRowAction(data: Record<string, unknown>, action: ParsedRowAction): void {
  const segments = action.path.split('.').filter(Boolean)
  if (segments.length === 0 || hasForbiddenPathSegment(segments))
    return
  const existing = getAtPath(data, segments)
  const rows = Array.isArray(existing) ? [...existing] : []
  if (action.op === 'add') {
    if (rows.length < MAX_REPEATABLE_ROWS)
      rows.push({})
  }
  else if (action.op === 'remove' && action.index !== undefined && action.index < rows.length) {
    rows.splice(action.index, 1)
  }
  else if (action.op === 'up' && action.index !== undefined && action.index > 0 && action.index < rows.length) {
    const tmp = rows[action.index - 1]
    rows[action.index - 1] = rows[action.index]
    rows[action.index] = tmp
  }
  else if (action.op === 'down' && action.index !== undefined && action.index >= 0 && action.index + 1 < rows.length) {
    const tmp = rows[action.index + 1]
    rows[action.index + 1] = rows[action.index]
    rows[action.index] = tmp
  }
  setAtPath(data, segments, rows)
}

/** Normalizes dotted issue paths (`items.0.title`) to bracketed input names (`items[0].title`). */
export function normalizeFieldErrorPath(path: string): string {
  return path.replace(/\.(\d+)(?=\.|$)/g, '[$1]')
}

function serializeYamlScalar(value: unknown): string {
  if (value === null || value === undefined)
    return 'null'
  if (typeof value === 'boolean')
    return value ? 'true' : 'false'
  if (typeof value === 'number')
    return Number.isFinite(value) ? String(value) : 'null'
  if (value instanceof Date)
    return JSON.stringify(value.toISOString())
  const str = String(value)
  if (str.length === 0)
    return '""'
  if (str.includes('\n') || str.includes('\r'))
    return JSON.stringify(str)
  if (str.trim() !== str || YAML_RESERVED_RE.test(str) || !YAML_PLAIN_SAFE_RE.test(str))
    return JSON.stringify(str)
  return str
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date)
}

function serializeYamlObject(obj: Record<string, unknown>, indent: number): string[] {
  const pad = ' '.repeat(indent)
  const lines: string[] = []
  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined)
      continue
    const yamlKey = /^[a-zA-Z0-9_-]+$/.test(key) ? key : JSON.stringify(key)
    if (Array.isArray(value)) {
      if (value.length === 0) {
        lines.push(`${pad}${yamlKey}: []`)
      }
      else {
        lines.push(`${pad}${yamlKey}:`)
        lines.push(...serializeYamlArray(value, indent + 2))
      }
    }
    else if (isRecord(value)) {
      const inner = serializeYamlObject(value, indent + 2)
      if (inner.length === 0) {
        lines.push(`${pad}${yamlKey}: {}`)
      }
      else {
        lines.push(`${pad}${yamlKey}:`)
        lines.push(...inner)
      }
    }
    else {
      lines.push(`${pad}${yamlKey}: ${serializeYamlScalar(value)}`)
    }
  }
  return lines
}

function serializeYamlArray(arr: readonly unknown[], indent: number): string[] {
  const pad = ' '.repeat(indent)
  const lines: string[] = []
  for (const item of arr) {
    if (isRecord(item)) {
      const inner = serializeYamlObject(item, indent + 2)
      if (inner.length === 0) {
        lines.push(`${pad}- {}`)
      }
      else {
        lines.push(`${pad}- ${inner[0]!.slice(indent + 2)}`)
        for (let i = 1; i < inner.length; i++)
          lines.push(inner[i]!)
      }
    }
    else if (Array.isArray(item)) {
      lines.push(`${pad}- ${JSON.stringify(item)}`)
    }
    else {
      lines.push(`${pad}- ${serializeYamlScalar(item)}`)
    }
  }
  return lines
}

/** Serializes a frontmatter object into clean YAML text. */
export function serializeFrontmatterYaml(data: Record<string, unknown>): string {
  return serializeYamlObject(data, 0).join('\n')
}

/** Serializes frontmatter and Markdown body into a `.md` file string. */
export function serializeMarkdownEntry(data: Record<string, unknown>, body: string): string {
  const yaml = serializeFrontmatterYaml(data)
  const normalizedBody = body.replace(/\r\n/g, '\n')
  const trimmedBody = normalizedBody.endsWith('\n') || normalizedBody.length === 0
    ? normalizedBody
    : `${normalizedBody}\n`
  return yaml.length > 0
    ? `---\n${yaml}\n---\n\n${trimmedBody}`
    : `---\n---\n\n${trimmedBody}`
}
