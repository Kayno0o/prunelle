// How each name a destructuring pattern binds is read from a source expression, so a destructured prop or loop row stays reactive.

import type { Node, ObjectPattern } from 'oxc-parser'
import { walk } from './ast'
import { SourceEditor } from './patch'
import { referencesAny } from './scope'
import { collectPatternNames, containsJsx } from './shared'

export interface PatternContext {
  code: string
  jsxNodes: WeakSet<Node>
  use: (name: string) => string
  freshVar: (prefix?: string) => string
  compileExpression: (node: Node, rewrites: ReadonlyMap<string, string>) => string
}

const IDENTIFIER_RE = /^[\w$]+$/

function hoistInto(ctx: PatternContext, hoisted: string[], init: string): string {
  const name = ctx.freshVar('__d')
  hoisted.push(`const ${name} = ${init};`)
  return name
}

function isReactiveDefault(node: Node, running: ReadonlyMap<string, string>): boolean {
  if (running.size > 0 && referencesAny(node, new Set(running.keys())))
    return true
  let reactive = false
  const callCallees = new WeakSet<Node>()
  walk(node, (child) => {
    if (reactive)
      return false
    if (child.type === 'ArrowFunctionExpression' || child.type === 'FunctionExpression' || child.type === 'FunctionDeclaration')
      return false
    if (child.type === 'CallExpression') {
      callCallees.add(child.callee)
      return undefined
    }
    // Any property read outside a direct call callee (e.g. `sig.value`, `theme.label`, `store[k]`) may be reactive and must not be frozen by untracked `propDefault`.
    if (child.type === 'MemberExpression' && !callCallees.has(child)) {
      reactive = true
      return false
    }
    return undefined
  })
  return reactive
}

// Walks a pattern, recording in `reads` how each identifier is read from `src`. With `hoisted`, defaults and computed keys become statements for the start of the body.
function createBinder(
  ctx: PatternContext,
  reads: Map<string, string>,
  running: Map<string, string>,
  hoisted: string[] | undefined,
): (pat: Node, src: string) => void {
  const { jsxNodes, use, freshVar, compileExpression } = ctx

  const hoist = (init: string): string => hoistInto(ctx, hoisted!, init)
  const unsourced = new Set<string>()

  function bindDefault(pat: Extract<Node, { type: 'AssignmentPattern' }>, src: string): void {
    const defExpr = compileExpression(pat.right, running)
    const simpleDef = pat.right.type === 'Literal' || pat.right.type === 'Identifier'
    const reactiveDef = !simpleDef && !containsJsx(pat.right, jsxNodes) && isReactiveDefault(pat.right, running)
    let fallback = simpleDef ? defExpr : `(${defExpr})`
    if (!simpleDef && !reactiveDef && hoisted !== undefined)
      fallback = `${hoist(`${use('propDefault')}(() => (${defExpr}), ${src} === undefined)`)}()`
    let nextSrc: string
    if (pat.left.type !== 'Identifier' && hoisted !== undefined) {
      const v = freshVar('__v')
      nextSrc = `${hoist(`() => { const ${v} = ${src}; return ${v} === undefined ? ${fallback} : ${v}; }`)}()`
    }
    else {
      nextSrc = `(${src} === undefined ? ${fallback} : ${src})`
    }
    bind(pat.left, nextSrc)
  }

  function bindObject(pat: Extract<Node, { type: 'ObjectPattern' }>, src: string): void {
    const excludedKeys: string[] = []
    let canOmit = hoisted !== undefined
    for (const prop of pat.properties) {
      if (prop.type === 'RestElement') {
        if (canOmit) {
          const restRead = `${use('omit')}(${src}, [${excludedKeys.join(', ')}])`
          // A props object keeps its keys for the whole call, so its rest is made once: one object on every read, its getters still reactive. A nested source may be replaced, so its rest is read anew.
          bind(prop.argument, IDENTIFIER_RE.test(src) ? hoist(restRead) : restRead)
        }
        continue
      }
      let propSrc: string | undefined
      if (!prop.computed && prop.key.type === 'Identifier') {
        excludedKeys.push(JSON.stringify(prop.key.name))
        propSrc = `${src}.${prop.key.name}`
      }
      else if (!prop.computed && prop.key.type === 'Literal' && (typeof prop.key.value === 'string' || typeof prop.key.value === 'number')) {
        excludedKeys.push(JSON.stringify(String(prop.key.value)))
        propSrc = `${src}[${JSON.stringify(prop.key.value)}]`
      }
      else if (prop.computed && hoisted !== undefined) {
        const keyVar = hoist(compileExpression(prop.key, running))
        excludedKeys.push(`typeof ${keyVar} === 'symbol' ? ${keyVar} : String(${keyVar})`)
        propSrc = `${src}[${keyVar}]`
      }
      else {
        canOmit = false
      }
      if (propSrc === undefined)
        collectPatternNames(prop.value, unsourced)
      else
        bind(prop.value, propSrc)
    }
  }

  function bind(pat: Node, src: string): void {
    // A name a read cannot source here (under a computed key with nothing hoisted) and every name whose default reads one are read through a getter of their own.
    if (unsourced.size > 0 && pat.type !== 'Identifier' && referencesAny(pat, unsourced)) {
      collectPatternNames(pat, unsourced)
      return
    }
    if (pat.type === 'Identifier') {
      reads.set(pat.name, src)
      running.set(pat.name, src)
    }
    else if (pat.type === 'AssignmentPattern') {
      bindDefault(pat, src)
    }
    else if (pat.type === 'ObjectPattern') {
      bindObject(pat, src)
    }
    else if (pat.type === 'ArrayPattern') {
      for (let i = 0; i < pat.elements.length; i++) {
        const el = pat.elements[i]
        if (el == null)
          continue
        if (el.type === 'RestElement')
          bind(el.argument, `Array.from(${src}).slice(${i})`)
        else
          bind(el, `${src}[${i}]`)
      }
    }
  }

  return bind
}

// The source of a pattern node as a getter parameter: type annotations dropped, defaults and computed keys compiled.
function compilePatternSource(ctx: PatternContext, patNode: Node, outerRewrites: ReadonlyMap<string, string>): string {
  const sub = new SourceEditor(ctx.code.slice(patNode.start, patNode.end))
  const base = patNode.start
  const patchPattern = (p: Node | null | undefined): void => {
    if (p === null || p === undefined)
      return
    if ('typeAnnotation' in p && p.typeAnnotation != null) {
      const ann = p.typeAnnotation as Node
      sub.remove(ann.start - base, ann.end - base)
    }
    switch (p.type) {
      case 'AssignmentPattern':
        patchPattern(p.left)
        sub.replace(p.right.start - base, p.right.end - base, ctx.compileExpression(p.right, outerRewrites))
        return
      case 'RestElement':
        patchPattern(p.argument)
        return
      case 'ArrayPattern':
        for (const el of p.elements)
          patchPattern(el)
        return
      case 'ObjectPattern':
        for (const prop of p.properties) {
          if (prop.type === 'RestElement') {
            patchPattern(prop.argument)
          }
          else {
            if (prop.computed)
              sub.replace(prop.key.start - base, prop.key.end - base, ctx.compileExpression(prop.key, outerRewrites))
            patchPattern(prop.value)
          }
        }
    }
  }
  patchPattern(patNode)
  return sub.toString()
}

type ObjectProperty = Extract<ObjectPattern['properties'][number], { type: 'Property' }>

function propertySource(ctx: PatternContext, prop: ObjectProperty, outerRewrites: ReadonlyMap<string, string>): string {
  const sub = new SourceEditor(ctx.code.slice(prop.start, prop.end))
  const base = prop.start
  if (prop.computed)
    sub.replace(prop.key.start - base, prop.key.end - base, ctx.compileExpression(prop.key, outerRewrites))
  sub.replace(prop.value.start - base, prop.value.end - base, compilePatternSource(ctx, prop.value, outerRewrites))
  return sub.toString()
}

// The pattern a read runs: only the property binding `name`, so another property's default does not run on this read, plus the earlier properties its default reads.
function patternFor(ctx: PatternContext, pattern: Node, name: string, outerRewrites: ReadonlyMap<string, string>): string {
  if (pattern.type === 'ObjectPattern') {
    const props = (pattern as ObjectPattern).properties
    const boundBy = (prop: (typeof props)[number]): Set<string> => {
      const bound = new Set<string>()
      collectPatternNames(prop.type === 'RestElement' ? prop.argument : prop.value, bound)
      return bound
    }
    const at = props.findIndex(prop => prop.type === 'Property' && boundBy(prop).has(name))
    if (at !== -1) {
      const needed = [props[at] as ObjectProperty]
      for (let i = at - 1; i >= 0; i--) {
        const earlier = props[i]!
        if (earlier.type === 'Property' && needed.some(later => referencesAny(later, boundBy(earlier))))
          needed.unshift(earlier)
      }
      return `{ ${needed.map(prop => propertySource(ctx, prop, outerRewrites)).join(', ')} }`
    }
  }
  return compilePatternSource(ctx, pattern, outerRewrites)
}

// How each name a destructuring pattern binds is read from `source` on every access, so reads stay reactive.
// With `hoisted`, a default (at any nesting depth) and a nested pattern's getter become statements for the start of the body (evaluated once per call/row) instead of running on every read.
export function patternReads(
  ctx: PatternContext,
  pattern: Node,
  source: string,
  outerRewrites: ReadonlyMap<string, string>,
  hoisted?: string[],
): Map<string, string> {
  const reads = new Map<string, string>()
  const running = new Map(outerRewrites)
  createBinder(ctx, reads, running, hoisted)(pattern, source)

  const names = new Set<string>()
  collectPatternNames(pattern, names)
  for (const name of names) {
    if (reads.has(name))
      continue
    const getter = `(${patternFor(ctx, pattern, name, outerRewrites)}) => ${name}`
    reads.set(name, hoisted === undefined ? `(${getter})(${source})` : `${hoistInto(ctx, hoisted, getter)}(${source})`)
  }
  return reads
}
