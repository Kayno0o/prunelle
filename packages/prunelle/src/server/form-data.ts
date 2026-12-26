// Shared FormData parser for API route schemas and server actions, kept separate from `action.ts` so action runtime shakes out when unused.

export const UNSAFE_NESTED_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
export const MAX_NESTED_DEPTH = 10

/** A form field whose name both holds a value and nests dotted fields (`a` and `a.b`): the body has no shape that keeps both. */
export class FormFieldConflict extends Error {
  constructor(readonly field: string) {
    super(`form field "${field}" conflicts with another field`)
  }
}

function appendFormValue(target: Map<string, unknown>, key: string, value: FormDataEntryValue, forceArray: boolean, rawKey: string): void {
  if (!target.has(key)) {
    target.set(key, forceArray ? [value] : value)
    return
  }
  const prev = target.get(key)
  if (prev instanceof Map)
    throw new FormFieldConflict(rawKey)
  if (Array.isArray(prev))
    prev.push(value)
  else
    target.set(key, [prev, value])
}

function mapToRecord(map: Map<string, unknown>): Record<string, unknown> {
  const entries: [string, unknown][] = []
  for (const [k, v] of map)
    entries.push([k, v instanceof Map ? mapToRecord(v) : v])
  return Object.fromEntries(entries)
}

/** Parses `FormData` into a plain record, mapping trailing `[]` names to arrays and dotted names (`a.b`, `a.b.c`) to nested objects safely; throws `FormFieldConflict` when a name both holds a value and nests others. */
export function parseFormData(formData: FormData): Record<string, unknown> {
  const out = new Map<string, unknown>()
  for (const [rawKey, val] of formData.entries()) {
    const forceArray = rawKey.length > 2 && rawKey.endsWith('[]')
    const key = forceArray ? rawKey.slice(0, -2) : rawKey
    if (!key.includes('.')) {
      appendFormValue(out, key, val, forceArray, rawKey)
      continue
    }
    const parts = key.split('.')
    let unsafe = false
    let emptyPart = false
    for (let i = 0; i < parts.length; i++) {
      const seg = parts[i]!
      if (UNSAFE_NESTED_KEYS.has(seg)) {
        unsafe = true
        break
      }
      if (seg.length === 0)
        emptyPart = true
    }
    if (unsafe)
      continue
    if (parts.length > MAX_NESTED_DEPTH || emptyPart) {
      appendFormValue(out, key, val, forceArray, rawKey)
      continue
    }
    let cur = out
    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i]!
      if (!cur.has(seg)) {
        const next = new Map<string, unknown>()
        cur.set(seg, next)
        cur = next
        continue
      }
      const held = cur.get(seg)
      if (!(held instanceof Map))
        throw new FormFieldConflict(rawKey)
      cur = held
    }
    appendFormValue(cur, parts[parts.length - 1]!, val, forceArray, rawKey)
  }
  return mapToRecord(out)
}
