// Whether a page's JSX can render anything to read, for the notice pages `prunelle check` expects someone to have written.

import type { Program } from 'oxc-parser'
import { walk } from './ast'
import { isComponentTag, jsxTagName } from './shared'

/** True when the module has JSX but none of it holds text, an expression or a component, so the page renders nothing to read. A module with no JSX at all is not judged. */
export function rendersNoText(program: Program): boolean {
  let hasJsx = false
  let hasContent = false
  walk(program, (node): undefined => {
    if (node.type === 'JSXElement' || node.type === 'JSXFragment') {
      hasJsx = true
      if (node.type === 'JSXElement' && isComponentTag(jsxTagName(node.openingElement.name)))
        hasContent = true
      for (const child of node.children) {
        if (child.type === 'JSXText' ? child.value.trim() !== '' : child.type === 'JSXSpreadChild' || (child.type === 'JSXExpressionContainer' && child.expression.type !== 'JSXEmptyExpression'))
          hasContent = true
      }
    }
    return undefined
  })
  return hasJsx && !hasContent
}
