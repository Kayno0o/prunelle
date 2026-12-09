// The syntax tools the migration needs: parse a file, walk its tree, and patch spans of its source.

import type { Node, Program } from 'oxc-parser'
import { parseSync, visitorKeys } from 'oxc-parser'

export type AstNode = Node

const TS_FILE_RE = /\.[cm]?ts$/i

/** Parses a TS or TSX file; a syntax error throws `file:line:column: error: syntax error: <what>`. */
export function parseTsx(file: string, code: string): Program {
  const result = parseSync(file, code, { lang: TS_FILE_RE.test(file) ? 'ts' : 'tsx', sourceType: 'module' })
  const first = result.errors[0]
  if (first === undefined)
    return result.program
  const before = code.slice(0, first.labels?.[0]?.start ?? 0).split('\n')
  throw new Error(`${file}:${before.length}:${before.at(-1)!.length + 1}: error: syntax error: ${first.message}`)
}

/** Visits `node` and its children depth first; a visitor returning `false` skips the children of that node. */
export function walk(node: unknown, visit: (node: Node) => boolean | void): void {
  if (Array.isArray(node)) {
    for (const item of node)
      walk(item, visit)
    return
  }
  if (node === null || typeof node !== 'object' || typeof (node as Node).type !== 'string')
    return
  const typed = node as Node
  if (visit(typed) === false)
    return
  for (const key of visitorKeys[typed.type] ?? [])
    walk((typed as unknown as Record<string, unknown>)[key], visit)
}

interface Patch {
  start: number
  end: number
  text: string
}

/** Collects replacements of spans of a source, applied together by `toString()`. */
export class SourceEditor {
  readonly #source: string
  readonly #patches: Patch[] = []

  constructor(source: string) {
    this.#source = source
  }

  replace(start: number, end: number, text: string): void {
    this.#patches.push({ start, end, text })
  }

  toString(): string {
    let out = ''
    let cursor = 0
    for (const { start, end, text } of this.#patches.toSorted((a, b) => a.start - b.start || a.end - b.end)) {
      if (start < cursor)
        throw new Error(`prunelle upgrade: overlapping source patch [${start}, ${end}] overlaps previous end ${cursor}`)
      out += this.#source.slice(cursor, start) + text
      cursor = end
    }
    return out + this.#source.slice(cursor)
  }
}
