// Shared compiler evaluation harnesses for SSR and DOM tests (replaces per-file `new Function` wrappers).

import { compileDom, compileSsr } from '../../src/compiler/index'
import * as domAttrs from '../../src/dom/attrs'
import * as domClaim from '../../src/dom/claim'
import * as domExtras from '../../src/dom/extras'
import * as domIndex from '../../src/dom/index'
import * as domLoop from '../../src/dom/loop'
import { createContext, selector, signal, store, useContext, useId } from '../../src/index'
import { Catch, Suspense } from '../../src/ssr/context'
import * as ssrRt from '../../src/ssr/index'

const tsTranspiler = new Bun.Transpiler({ loader: 'ts' })
const domRt: Record<string, unknown> = { ...domIndex, ...domAttrs, ...domClaim, ...domExtras, loop: domLoop.loop }
const ssrRtMap: Record<string, unknown> = { ...ssrRt }

// Helpers imported under a disambiguated alias (e.g. `template as __template$1`) when user code owns `__template`.
function renamedHelpers(compiled: string, rt: Record<string, unknown>): Array<[string, unknown]> {
  const pairs: Array<[string, unknown]> = []
  for (const m of compiled.matchAll(/\b(\w+) as (__\w+)/g)) {
    if (m[2] !== `__${m[1]}`)
      pairs.push([m[2]!, rt[m[1]!]])
  }
  return pairs
}

function stripModule(compiled: string): string {
  const noImports = compiled.replace(/^\s*import\s+[^\n]+\n?/gm, '')
  return tsTranspiler.transformSync(noImports)
    .replace(/^\s*export\s+(default\s+)?/gm, '')
}

function evalCompiled<T>(
  compiled: string,
  rt: Record<string, unknown>,
  defaults: Record<string, unknown>,
  bindings: Record<string, unknown>,
  returnExpr: string,
): T {
  const scope = new Map<string, unknown>()
  for (const [k, v] of Object.entries(rt))
    scope.set(`__${k}`, v)
  for (const [alias, v] of renamedHelpers(compiled, rt))
    scope.set(alias, v)
  for (const [k, v] of Object.entries(defaults))
    scope.set(k, v)
  for (const [k, v] of Object.entries(bindings))
    scope.set(k, v)
  const names = [...scope.keys()]
  const vals = [...scope.values()]
  const fn = new Function(...names, `${stripModule(compiled)}\nreturn ${returnExpr};`)
  return fn(...vals) as T
}

export interface EvalSsrOptions {
  compile?: Parameters<typeof compileSsr>[2] | undefined
  bindings?: Record<string, unknown> | undefined
  filename?: string | undefined
}

export interface EvalDomOptions {
  bindings?: Record<string, unknown> | undefined
  filename?: string | undefined
}

const SSR_DEFAULTS: Record<string, unknown> = { Suspense, Catch, createContext, useContext, signal, store, selector, useId }
const DOM_DEFAULTS: Record<string, unknown> = { signal, store, selector, useId }

/** Compiles TSX for SSR and returns the named exported function bound to the real SSR runtime. */
export function evalSsr<R = { __html: string }>(
  src: string,
  exportName = 'Page',
  options: EvalSsrOptions = {},
): (...args: unknown[]) => R {
  const compiled = compileSsr(options.filename ?? 'Test.tsx', src, options.compile).code
  return evalCompiled<(...args: unknown[]) => R>(compiled, ssrRtMap, SSR_DEFAULTS, options.bindings ?? {}, exportName)
}

/** Compiles TSX for the browser DOM runtime and returns the named exported function bound to the real DOM runtime. */
export function evalDom<R = Node>(
  src: string,
  exportName = 'Comp',
  options: EvalDomOptions = {},
): (...args: unknown[]) => R {
  const compiled = compileDom(options.filename ?? 'Test.tsx', src).code
  return evalCompiled<(...args: unknown[]) => R>(compiled, domRt, DOM_DEFAULTS, options.bindings ?? {}, exportName)
}
