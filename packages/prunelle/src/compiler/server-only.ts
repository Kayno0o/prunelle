// What must never reach a browser bundle, shared by `prunelle build` and `prunelle check`.

import type { MemberExpression, Node, Program } from 'oxc-parser'
import { visitorKeys } from 'oxc-parser'
import { loadDeclarations } from './analyze'
import { unwrapTsExpr } from './shared'

export const SERVER_ONLY_MODULES = new Set([
  'prunelle/server',
  'prunelle/config',
  'prunelle/internal/server',
  'prunelle/internal/ssr',
  'prunelle/build',
  'prunelle/test',
  'bun',
  'bun:sqlite',
  'bun:sql',
  'bun:ffi',
  'bun:dns',
  'bun:test',
  'bun:jsc',
  'node:assert',
  'node:assert/strict',
  'node:async_hooks',
  'node:buffer',
  'node:child_process',
  'node:cluster',
  'node:constants',
  'node:crypto',
  'node:dgram',
  'node:diagnostics_channel',
  'node:dns',
  'node:dns/promises',
  'node:domain',
  'node:events',
  'node:fs',
  'node:fs/promises',
  'node:http',
  'node:http2',
  'node:https',
  'node:inspector',
  'node:inspector/promises',
  'node:module',
  'node:net',
  'node:os',
  'node:path',
  'node:path/posix',
  'node:path/win32',
  'node:perf_hooks',
  'node:process',
  'node:punycode',
  'node:querystring',
  'node:readline',
  'node:readline/promises',
  'node:sqlite',
  'node:stream',
  'node:stream/promises',
  'node:stream/web',
  'node:string_decoder',
  'node:test',
  'node:timers',
  'node:timers/promises',
  'node:tls',
  'node:trace_events',
  'node:tty',
  'node:url',
  'node:util',
  'node:v8',
  'node:vm',
  'node:wasi',
  'node:worker_threads',
  'node:zlib',
  'fs',
  'fs/promises',
  'child_process',
  'crypto',
  'dns',
  'dns/promises',
  'async_hooks',
  'module',
  'vm',
  'os',
  'http2',
  'worker_threads',
  'cluster',
  'dgram',
  'tls',
  'readline',
  'readline/promises',
  'net',
  'http',
  'https',
  'zlib',
  'perf_hooks',
  'inspector',
  'inspector/promises',
  'sqlite',
  'v8',
  'tty',
  'diagnostics_channel',
  'wasi',
])

export function isServerOnlyModule(source: string): boolean {
  return source.startsWith('node:') || source.startsWith('bun:') || SERVER_ONLY_MODULES.has(source)
}

export const SERVER_ONLY_FILTER = new RegExp(`^(?:node:.+|bun:.+|${[...SERVER_ONLY_MODULES].map(m => m.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')).join('|')})$`)

// The client build inlines PUBLIC_* (from its own environment) and NODE_ENV; any other read ships a server variable name and crashes in the browser.
const CLIENT_ENV_KEY = /^(?:PUBLIC_\w*|NODE_ENV)$/
const IMPORT_META_SAFE_KEYS = new Set(['MODE', 'DEV', 'PROD'])
const TS_EXPR_WRAPPERS = new Set([
  'TSAsExpression',
  'TSSatisfiesExpression',
  'TSNonNullExpression',
  'TSTypeAssertion',
  'TSInstantiationExpression',
])

type EnvRootKind = 'process' | 'bun' | 'import.meta'

function propKeyName(member: MemberExpression): string | undefined {
  if (!member.computed && member.property.type === 'Identifier')
    return member.property.name
  if (member.computed && member.property.type === 'Literal' && typeof member.property.value === 'string')
    return member.property.value
  return undefined
}

function isEnvRoot(node: Node, shadowed: ReadonlySet<string>): EnvRootKind | undefined {
  const inner = unwrapTsExpr(node)
  if (inner.type !== 'MemberExpression' || propKeyName(inner) !== 'env')
    return undefined
  const obj = unwrapTsExpr(inner.object)
  if (obj.type === 'MetaProperty' && obj.meta.name === 'import' && obj.property.name === 'meta')
    return 'import.meta'
  if (obj.type === 'Identifier') {
    if (obj.name === 'process' && !shadowed.has('process'))
      return 'process'
    if (obj.name === 'Bun' && !shadowed.has('Bun'))
      return 'bun'
  }
  if (obj.type === 'MemberExpression') {
    const base = unwrapTsExpr(obj.object)
    if (base.type === 'Identifier' && base.name === 'globalThis' && !shadowed.has('globalThis')) {
      const key = propKeyName(obj)
      if (key === 'process')
        return 'process'
      if (key === 'Bun')
        return 'bun'
    }
  }
  return undefined
}

export interface PrivateEnvMatch {
  offset: number
  kind: 'process' | 'bun'
  /** More specific source (`'import.meta'`) while preserving `'process' | 'bun'` on `kind`. */
  source?: EnvRootKind | undefined
}

interface EnvScanState {
  found: PrivateEnvMatch | undefined
  loadCode: ReadonlySet<Node>
  isInlined: (key: string) => boolean
  acceptOffset: ((offset: number) => boolean) | undefined
}

function checkEnvMember(n: MemberExpression, shadowed: ReadonlySet<string>, state: EnvScanState): boolean {
  const rootKind = isEnvRoot(n.object, shadowed)
  if (rootKind !== undefined) {
    if (state.acceptOffset !== undefined && !state.acceptOffset(n.start))
      return true
    if (rootKind === 'bun') {
      state.found = { offset: n.start, kind: 'bun', source: 'bun' }
      return true
    }
    const key = propKeyName(n)
    if (rootKind === 'import.meta') {
      const allowed = key !== undefined && (IMPORT_META_SAFE_KEYS.has(key) || (key.startsWith('PUBLIC_') && state.isInlined(key)))
      if (!allowed)
        state.found = { offset: n.start, kind: 'process', source: 'import.meta' }
      return true
    }
    if (key === undefined || !state.isInlined(key))
      state.found = { offset: n.start, kind: 'process', source: 'process' }
    return true
  }
  const directKind = isEnvRoot(n, shadowed)
  if (directKind !== undefined) {
    if (state.acceptOffset === undefined || state.acceptOffset(n.start))
      state.found = { offset: n.start, kind: directKind === 'bun' ? 'bun' : 'process', source: directKind }
    return true
  }
  return false
}

function visitEnvPattern(pattern: Node | null | undefined, shadowed: Set<string>, state: EnvScanState): void {
  if (state.found !== undefined || pattern === null || pattern === undefined)
    return
  switch (pattern.type) {
    case 'Identifier':
      shadowed.add(pattern.name)
      return
    case 'AssignmentPattern':
      visitEnvNode(pattern.right, shadowed, state)
      visitEnvPattern(pattern.left, shadowed, state)
      return
    case 'RestElement':
      visitEnvPattern(pattern.argument, shadowed, state)
      return
    case 'TSParameterProperty':
      visitEnvPattern(pattern.parameter, shadowed, state)
      return
    case 'ArrayPattern':
      for (const el of pattern.elements) {
        if (el !== null)
          visitEnvPattern(el, shadowed, state)
      }
      return
    case 'ObjectPattern':
      for (const prop of pattern.properties) {
        if (prop.type === 'RestElement') {
          visitEnvPattern(prop.argument, shadowed, state)
        }
        else {
          if (prop.computed)
            visitEnvNode(prop.key, shadowed, state)
          visitEnvPattern(prop.value, shadowed, state)
        }
      }
  }
}

function visitEnvStatements(body: readonly Node[], shadowed: Set<string>, state: EnvScanState): void {
  for (const stmt of body) {
    const decl = (stmt.type === 'ExportNamedDeclaration' || stmt.type === 'ExportDefaultDeclaration') ? stmt.declaration : stmt
    if ((decl?.type === 'FunctionDeclaration' || decl?.type === 'ClassDeclaration') && decl.id !== null)
      shadowed.add(decl.id.name)
  }
  for (const stmt of body) {
    const varDecl = stmt.type === 'VariableDeclaration'
      ? stmt
      : stmt.type === 'ExportNamedDeclaration' && stmt.declaration?.type === 'VariableDeclaration'
        ? stmt.declaration
        : undefined
    if (varDecl !== undefined) {
      for (const d of varDecl.declarations) {
        visitEnvNode(d.init, shadowed, state)
        visitEnvPattern(d.id, shadowed, state)
      }
    }
    else {
      visitEnvNode(stmt, shadowed, state)
    }
  }
}

function visitEnvScoped(n: Node, shadowed: Set<string>, state: EnvScanState): boolean {
  if (n.type === 'ArrowFunctionExpression' || n.type === 'FunctionExpression' || n.type === 'FunctionDeclaration') {
    const next = new Set(shadowed)
    if (n.type !== 'ArrowFunctionExpression' && n.id !== null)
      next.add(n.id.name)
    for (const p of n.params)
      visitEnvPattern(p, next, state)
    visitEnvNode(n.body, next, state)
    return true
  }
  if (n.type === 'Program' || n.type === 'BlockStatement') {
    visitEnvStatements(n.body, new Set(shadowed), state)
    return true
  }
  if (n.type === 'CatchClause') {
    const next = new Set(shadowed)
    visitEnvPattern(n.param, next, state)
    visitEnvNode(n.body, next, state)
    return true
  }
  if (n.type === 'ForInStatement' || n.type === 'ForOfStatement') {
    visitEnvNode(n.right, shadowed, state)
    const next = new Set(shadowed)
    if (n.left.type === 'VariableDeclaration')
      for (const d of n.left.declarations) visitEnvPattern(d.id, next, state)
    else
      visitEnvNode(n.left, shadowed, state)
    visitEnvNode(n.body, next, state)
    return true
  }
  if (n.type === 'ForStatement') {
    const next = new Set(shadowed)
    if (n.init?.type === 'VariableDeclaration') {
      for (const d of n.init.declarations) {
        visitEnvNode(d.init, next, state)
        visitEnvPattern(d.id, next, state)
      }
    }
    else {
      visitEnvNode(n.init, next, state)
    }
    visitEnvNode(n.test, next, state)
    visitEnvNode(n.update, next, state)
    visitEnvNode(n.body, next, state)
    return true
  }
  return false
}

function visitEnvNode(node: unknown, shadowed: Set<string>, state: EnvScanState): void {
  if (state.found !== undefined || node === null || typeof node !== 'object')
    return
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++)
      visitEnvNode(node[i], shadowed, state)
    return
  }
  const n = node as Node
  if (typeof n.type !== 'string' || state.loadCode.has(n))
    return
  if (n.type === 'MemberExpression' && checkEnvMember(n, shadowed, state))
    return
  if (visitEnvScoped(n, shadowed, state))
    return
  if (n.type.startsWith('TS')) {
    if (TS_EXPR_WRAPPERS.has(n.type))
      visitEnvNode((n as { expression?: unknown }).expression, shadowed, state)
    return
  }
  const keys = visitorKeys[n.type]
  if (keys === undefined)
    return
  const rec = n as unknown as Record<string, unknown>
  for (let i = 0; i < keys.length; i++) {
    const val = rec[keys[i]!]
    if (val !== null && typeof val === 'object')
      visitEnvNode(val, shadowed, state)
  }
}

/** Offset and source (`process`, `bun`, or `import.meta`) of the first private env read outside `load()`, or `undefined`. */
export function findPrivateEnv(
  program: Program,
  isInlined: (key: string) => boolean = key => CLIENT_ENV_KEY.test(key),
  acceptOffset?: (offset: number) => boolean,
): PrivateEnvMatch | undefined {
  const state: EnvScanState = {
    found: undefined,
    loadCode: new Set<Node>(loadDeclarations(program)),
    isInlined,
    acceptOffset,
  }
  visitEnvNode(program, new Set(), state)
  return state.found
}

/** Byte offset of the first private `process.env`, `Bun.env`, or `import.meta.env` read outside `load()`, or `undefined`. */
export function findPrivateEnvOffset(program: Program, isInlined: (key: string) => boolean = key => CLIENT_ENV_KEY.test(key)): number | undefined {
  return findPrivateEnv(program, isInlined)?.offset
}

/** True when the module reads private `process.env`, `Bun.env`, or `import.meta.env` outside its `load()` (stripped from client code). */
export function readsPrivateEnv(program: Program, isInlined: (key: string) => boolean = key => CLIENT_ENV_KEY.test(key)): boolean {
  return findPrivateEnvOffset(program, isInlined) !== undefined
}
