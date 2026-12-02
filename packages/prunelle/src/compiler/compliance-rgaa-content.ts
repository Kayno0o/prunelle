// What an element says or carries, read from its children: a link's whole text (RGAA 6.1), a video's caption track (4.3), a table's caption (5.4).

import type { JSXChild, JSXElement } from 'oxc-parser'
import { isComponentTag, jsxTagName, staticLiteral, unwrapTsExpr } from './shared'

// Link texts that say nothing of where the link goes once read alone, as a screen reader's list of links reads them.
const GENERIC_LINK_TEXTS = new Set([
  'ici', 'cliquez ici', 'cliquer ici', 'en savoir plus', 'savoir plus', 'lire la suite', 'la suite', 'suite', 'voir plus', 'voir', 'plus', 'plus de détails', 'détails', 'lien', 'ce lien',
  'here', 'click here', 'read more', 'more', 'learn more', 'see more', 'more details', 'details', 'link', 'this link',
])
// Punctuation and arrows a generic text is often dressed in: "Lire la suite…", "En savoir plus →".
// Pieces join as the browser renders them, so `<span>Lire</span>la suite` reads "Lirela suite".
const DRESSING_RE = /[\s.,;:!?…»«›‹→←>()[\]-]+/g
const CAPTION_KINDS = new Set(['captions', 'subtitles'])

function textOf(children: readonly JSXChild[]): string | undefined {
  let text = ''
  for (const child of children) {
    if (child.type === 'JSXText') {
      text += child.value
    }
    else if (child.type === 'JSXFragment') {
      const inner = textOf(child.children)
      if (inner === undefined)
        return undefined
      text += inner
    }
    else if (child.type === 'JSXElement') {
      const tag = jsxTagName(child.openingElement.name)
      // A component may render anything, and an image or a drawing adds its own name.
      const inner = isComponentTag(tag) || tag === 'img' || tag === 'svg' ? undefined : textOf(child.children)
      if (inner === undefined)
        return undefined
      text += inner
    }
    else if (child.type === 'JSXExpressionContainer' && child.expression.type !== 'JSXEmptyExpression') {
      const literal = staticLiteral(unwrapTsExpr(child.expression))
      if (!literal.ok || typeof literal.value !== 'string')
        return undefined
      text += literal.value
    }
  }
  return text
}

/** The text of a link when the whole of it is generic ("Lire la suite", "click here"); undefined when it names its target or is not known before render. */
export function genericLinkText(element: JSXElement): string | undefined {
  const text = textOf(element.children)
  if (text === undefined)
    return undefined
  return GENERIC_LINK_TEXTS.has(text.toLowerCase().replace(DRESSING_RE, ' ').trim()) ? text.replace(/\s+/g, ' ').trim() : undefined
}

/** Whether `children` may hold an element `matches` accepts: a component or an expression might render one. */
function mayHold(children: readonly JSXChild[], matches: (el: JSXElement, tag: string) => boolean): boolean {
  for (const child of children) {
    if (child.type === 'JSXExpressionContainer' && child.expression.type !== 'JSXEmptyExpression')
      return true
    if (child.type === 'JSXFragment' && mayHold(child.children, matches))
      return true
    if (child.type === 'JSXElement') {
      const tag = jsxTagName(child.openingElement.name)
      if (isComponentTag(tag) || matches(child, tag))
        return true
    }
  }
  return false
}

// A track whose kind is captions or subtitles, or is set by a spread or an expression known only at render.
function mayCaption(track: JSXElement): boolean {
  for (const attr of track.openingElement.attributes) {
    if (attr.type === 'JSXSpreadAttribute')
      return true
    if (attr.name.type !== 'JSXIdentifier' || attr.name.name !== 'kind' || attr.value === null)
      continue
    if (attr.value.type === 'Literal')
      return CAPTION_KINDS.has(String(attr.value.value).toLowerCase())
    if (attr.value.type !== 'JSXExpressionContainer' || attr.value.expression.type === 'JSXEmptyExpression')
      return false
    const literal = staticLiteral(unwrapTsExpr(attr.value.expression))
    return !literal.ok || CAPTION_KINDS.has(String(literal.value).toLowerCase())
  }
  return false
}

/** A `<video>` none of whose children is, or may render, a `<track kind="captions">` or `kind="subtitles"`. */
export function videoWithoutCaptions(element: JSXElement): boolean {
  return !mayHold(element.children, (el, tag) => tag === 'track' && mayCaption(el))
}

/** A `<table>` none of whose children is, or may render, a `<caption>`. */
export function tableWithoutCaption(element: JSXElement): boolean {
  return !mayHold(element.children, (_el, tag) => tag === 'caption')
}
