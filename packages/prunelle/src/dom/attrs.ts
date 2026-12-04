// Attribute, class, property and style bindings, in a module of their own (`dom-attrs`): only the islands that bind one load it.

import { isStringBoolAttr, isUnsafeUrlAttr, URL_ATTRS, VALID_ATTR_NAME } from '../attrs'
import { eachStyleProp } from '../style'
import { assertRenderable } from '../unrenderable'
import { isHydrating } from './index'

export function setClass(el: Element, value: unknown): void {
  if (process.env.NODE_ENV !== 'production')
    assertRenderable(value, 'class')
  const str = value == null || typeof value === 'boolean' ? '' : String(value)
  const cur = el.className
  if (typeof cur === 'string') {
    if (cur !== str) {
      if (str === '')
        el.removeAttribute('class')
      else
        el.className = str
    }
  }
  else if (str === '') {
    el.removeAttribute('class')
  }
  else {
    el.setAttribute('class', str)
  }
}

const XLINK_NS = 'http://www.w3.org/1999/xlink'

function removeAttr(el: Element, name: string, isXlink: boolean): void {
  if (isXlink) {
    if (el.hasAttributeNS(XLINK_NS, 'href'))
      el.removeAttributeNS(XLINK_NS, 'href')
  }
  else if (el.hasAttribute(name)) {
    el.removeAttribute(name)
  }
}

function writeAttr(el: Element, name: string, isXlink: boolean, next: string): void {
  if (isXlink) {
    if (el.getAttributeNS(XLINK_NS, 'href') !== next)
      el.setAttributeNS(XLINK_NS, name, next)
  }
  else if (el.getAttribute(name) !== next) {
    el.setAttribute(name, next)
  }
}

export function setAttr(el: Element, name: string, value: unknown): void {
  if (!VALID_ATTR_NAME.test(name))
    return
  const lower = name.toLowerCase()
  if (lower.startsWith('on') || lower === 'innerhtml' || lower === 'srcdoc')
    return
  if (process.env.NODE_ENV !== 'production')
    assertRenderable(value, name)
  const isXlink = name === 'xlink:href'
  if (value == null) {
    removeAttr(el, name, isXlink)
  }
  else if (typeof value === 'boolean') {
    if (isStringBoolAttr(lower))
      writeAttr(el, name, isXlink, value ? 'true' : 'false')
    else if (value)
      writeAttr(el, name, isXlink, '')
    else
      removeAttr(el, name, isXlink)
  }
  else if (URL_ATTRS.has(lower) && isUnsafeUrlAttr(lower, value, el.tagName)) {
    if (process.env.NODE_ENV !== 'production')
      console.warn(`prunelle: dropped unsafe URL on <${el.tagName.toLowerCase()} ${name}>.`)
    removeAttr(el, name, isXlink)
  }
  else {
    writeAttr(el, name, isXlink, String(value))
  }
}

export function setProp(el: Element, name: string, value: unknown): void {
  const next = name === 'value'
    ? (value == null || typeof value === 'boolean' ? '' : String(value))
    : Boolean(value)
  const rec = el as unknown as Record<string, unknown>
  if (rec[name] !== next)
    rec[name] = next
}

/** The `value` of a `<select multiple>`: an array selects the options it lists, as SSR renders them; anything else is a plain value. */
export function setSelectValues(el: HTMLSelectElement, value: unknown): void {
  if (!Array.isArray(value) || !el.multiple)
    return setProp(el, 'value', value)
  for (const option of el.options)
    option.selected = value.some(v => String(v) === option.value)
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
    if (el.style.cssText !== value)
      el.style.cssText = value
  }
  else if (typeof value === 'object') {
    const next = Object.create(null) as Record<string, string>
    eachStyleProp(value as Record<string, unknown>, (prop, raw) => {
      next[prop] = raw
    })
    let prevObj = typeof prev === 'object' ? prev : undefined
    if (prev === undefined && isHydrating() && el.style.length > 0) {
      prevObj = Object.create(null) as Record<string, string>
      for (let i = 0; i < el.style.length; i++) {
        const prop = el.style.item(i)
        const val = el.style.getPropertyValue(prop)
        const prio = el.style.getPropertyPriority(prop)
        prevObj[prop] = prio ? `${val} !${prio}` : val
      }
    }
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
    ;(prevStyles ??= new WeakMap()).set(el, next)
  }
}
