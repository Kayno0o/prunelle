// Attribute, class, property and style bindings, in a module of their own (`dom-attrs`): only the islands that bind one load it.

import { isBlockedAttr, isStringBoolAttr, isUnsafeUrlAttr } from '../attrs'
import { styleText } from '../style'
import { assertRenderable } from '../unrenderable'

export function setClass(el: Element, value: unknown): void {
  if (process.env.NODE_ENV !== 'production')
    assertRenderable(value, 'class')
  const str = value == null || value === false ? '' : String(value)
  if (typeof el.className === 'string') {
    if (el.className !== str) {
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

export function setAttr(el: Element, name: string, value: unknown): void {
  if (isBlockedAttr(name))
    return
  if (process.env.NODE_ENV !== 'production')
    assertRenderable(value, name)
  const isXlink = name === 'xlink:href'
  const remove = (): void => {
    if (isXlink)
      el.removeAttributeNS(XLINK_NS, 'href')
    else
      el.removeAttribute(name)
  }
  if (value == null) {
    remove()
  }
  else if (typeof value === 'boolean') {
    if (isStringBoolAttr(name))
      el.setAttribute(name, value ? 'true' : 'false')
    else if (value)
      el.setAttribute(name, '')
    else
      remove()
  }
  else if (isUnsafeUrlAttr(name, value, el.tagName)) {
    if (process.env.NODE_ENV !== 'production')
      console.warn(`prunelle: dropped unsafe URL on <${el.tagName.toLowerCase()} ${name}>.`)
    remove()
  }
  else if (isXlink) {
    el.setAttributeNS(XLINK_NS, name, String(value))
  }
  else {
    el.setAttribute(name, String(value))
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

export function setStyle(el: HTMLElement, value: unknown): void {
  if (value == null || value === false) {
    el.removeAttribute('style')
  }
  else if (typeof value === 'string') {
    el.style.cssText = value
  }
  else if (typeof value === 'object') {
    el.style.cssText = styleText(value as Record<string, unknown>)
  }
}
