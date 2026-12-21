// Attribute, class, property and style bindings, in a module of their own (`dom-attrs`): only the islands that bind one load it.

import { isUnsafeUrlAttr, URL_ATTRS, VALID_ATTR_NAME } from '../attrs'
import { eachStyleProp } from '../style'
import { assertRenderable } from '../unrenderable'
import { isHydrating } from './index'

declare const PRUNELLE_SVG: boolean | undefined

export function setHtmlClass(el: HTMLElement, value: unknown): void {
  if (process.env.NODE_ENV !== 'production')
    assertRenderable(value, 'class')
  const str = value == null || typeof value === 'boolean' ? '' : String(value)
  if (el.className !== str) {
    if (!str) el.removeAttribute('class')
    else el.className = str
  }
}

export function setClass(el: Element, value: unknown): void {
  if (!(typeof PRUNELLE_SVG === 'undefined' || PRUNELLE_SVG)) {
    setHtmlClass(el as HTMLElement, value)
    return
  }
  if (process.env.NODE_ENV !== 'production')
    assertRenderable(value, 'class')
  const str = value == null || typeof value === 'boolean' ? '' : String(value)
  const cur = el.className
  if (typeof cur === 'string') {
    if (cur !== str) {
      if (!str) el.removeAttribute('class')
      else el.className = str
    }
  }
  else if (!str) {
    el.removeAttribute('class')
  }
  else {
    el.setAttribute('class', str)
  }
}

const XLINK_NS = 'http://www.w3.org/1999/xlink'

function writePlainAttr(el: Element, name: string, next: string): void {
  if (el.getAttribute(name) !== next)
    el.setAttribute(name, next)
}

// Fast attribute setter for statically validated non-URL, non-xlink attributes (no regex/URL_ATTRS import).
export function setSafeAttr(el: Element, name: string, value: unknown): void {
  if (process.env.NODE_ENV !== 'production')
    assertRenderable(value, name)
  if (value == null) {
    if (el.hasAttribute(name))
      el.removeAttribute(name)
  }
  else if (typeof value === 'boolean') {
    const lower = name.toLowerCase()
    if (lower.startsWith('aria-') || lower === 'draggable' || lower === 'spellcheck' || lower === 'contenteditable')
      writePlainAttr(el, name, value ? 'true' : 'false')
    else if (value)
      writePlainAttr(el, name, '')
    else if (el.hasAttribute(name))
      el.removeAttribute(name)
  }
  else {
    writePlainAttr(el, name, String(value))
  }
}

export function setAttr(el: Element, name: string, value: unknown): void {
  if (!VALID_ATTR_NAME.test(name))
    return
  const lower = name.toLowerCase()
  if (lower.startsWith('on') || lower === 'innerhtml' || lower === 'srcdoc')
    return
  if (value != null && typeof value !== 'boolean' && URL_ATTRS.has(lower) && isUnsafeUrlAttr(lower, value, el.tagName)) {
    if (process.env.NODE_ENV !== 'production')
      console.warn(`prunelle: dropped unsafe URL on <${el.tagName.toLowerCase()} ${name}>.`)
    value = null
  }
  if ((typeof PRUNELLE_SVG === 'undefined' || PRUNELLE_SVG) && name === 'xlink:href') {
    if (process.env.NODE_ENV !== 'production')
      assertRenderable(value, name)
    if (value == null || value === false) {
      if (el.hasAttributeNS(XLINK_NS, 'href'))
        el.removeAttributeNS(XLINK_NS, 'href')
    }
    else {
      const next = value === true ? '' : String(value)
      if (el.getAttributeNS(XLINK_NS, 'href') !== next)
        el.setAttributeNS(XLINK_NS, name, next)
    }
    return
  }
  setSafeAttr(el, name, value)
}

const SELECT_SYNC = /* @__PURE__ */ Symbol.for('pru.sv')

function applySelectValues(el: HTMLSelectElement, value: unknown[]): void {
  for (const option of el.options)
    option.selected = value.some(v => String(v) === option.value)
}

export function setProp(el: Element, name: string, value: unknown): void {
  if (name === 'value' && el.tagName === 'SELECT' && (el as HTMLSelectElement).multiple && Array.isArray(value))
    return setSelectValues(el as HTMLSelectElement, value)
  const next = name === 'value'
    ? (value == null || typeof value === 'boolean' ? '' : String(value))
    : Boolean(value)
  const rec = el as unknown as Record<PropertyKey, unknown>
  if (name === 'value' && el.tagName === 'SELECT')
    rec[SELECT_SYNC] = () => { if (rec.value !== next) rec.value = next }
  if (rec[name] !== next)
    rec[name] = next
}

/** The `value` of a `<select multiple>`: an array selects the options it lists, as SSR renders them; anything else is a plain value. */
export function setSelectValues(el: HTMLSelectElement, value: unknown): void {
  if (!Array.isArray(value) || !el.multiple)
    return setProp(el, 'value', value)
  ;(el as unknown as Record<PropertyKey, unknown>)[SELECT_SYNC] = () => applySelectValues(el, value)
  applySelectValues(el, value)
}

const IMPORTANT = /\s*!\s*important\s*$/i
let prevStyles: WeakMap<Element, Record<string, string> | string> | undefined

function applyProp(style: CSSStyleDeclaration, prop: string, raw: string): void {
  const important = IMPORTANT.test(raw)
  const val = important ? raw.replace(IMPORTANT, '') : raw
  const priority = important ? 'important' : ''
  if (style.getPropertyValue(prop) !== val || style.getPropertyPriority(prop) !== priority)
    style.setProperty(prop, val, priority)
}

function styleAttrMatches(attr: string | null, next: Record<string, string>): boolean {
  let count = 0
  for (const _ in next)
    count++
  if (attr === null || attr === '')
    return count === 0
  let matched = 0
  for (const part of attr.split(';')) {
    const colon = part.indexOf(':')
    if (colon === -1)
      continue
    const key = part.slice(0, colon).trim().toLowerCase()
    const val = part.slice(colon + 1).trim()
    if (next[key] !== val)
      return false
    matched++
  }
  return matched === count
}

export function setStyle(el: HTMLElement, value: unknown): void {
  const prev = prevStyles?.get(el)
  if (value == null || value === false) {
    prevStyles?.delete(el)
    if (prev !== undefined && typeof prev === 'object') {
      for (const prop in prev)
        el.style.removeProperty(prop)
      if (el.style.cssText === '' && el.hasAttribute('style'))
        el.removeAttribute('style')
    }
    else if (el.hasAttribute('style')) {
      el.removeAttribute('style')
    }
  }
  else if (typeof value === 'string') {
    if (prev === value)
      return
    ;(prevStyles ??= new WeakMap()).set(el, value)
    if (prev === undefined && isHydrating() && (el.getAttribute('style') ?? '') === value)
      return
    if (value === '') {
      if (el.hasAttribute('style'))
        el.removeAttribute('style')
    }
    else if (el.style.cssText !== value) {
      el.style.cssText = value
    }
  }
  else if (typeof value === 'object') {
    const next = Object.create(null) as Record<string, string>
    eachStyleProp(value as Record<string, unknown>, (prop, raw) => {
      next[prop] = raw
    })
    if (prev === undefined && isHydrating()) {
      ;(prevStyles ??= new WeakMap()).set(el, next)
      if (styleAttrMatches(el.getAttribute('style'), next))
        return
      if (el.hasAttribute('style'))
        el.style.cssText = ''
    }
    const prevObj = typeof prev === 'object' ? prev : undefined
    if (typeof prev === 'string' && prev !== '')
      el.style.cssText = ''
    if (prevObj !== undefined) {
      for (const prop in prevObj) {
        if (!(prop in next))
          el.style.removeProperty(prop)
      }
    }
    for (const prop in next) {
      const raw = next[prop]!
      if (prevObj === undefined || prevObj[prop] !== raw)
        applyProp(el.style, prop, raw)
    }
    if (el.style.cssText === '' && el.hasAttribute('style'))
      el.removeAttribute('style')
    ;(prevStyles ??= new WeakMap()).set(el, next)
  }
}
