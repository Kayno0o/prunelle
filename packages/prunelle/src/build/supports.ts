// Merges adjacent @supports blocks (and nested rules with the same selector) before Bun lowers CSS nesting, working around oven-sh/bun#45258 where sibling @supports blocks from Tailwind's color-mix() polyfill get dropped.

import type { BunPlugin, PluginBuilder } from 'bun'
import { existsSync } from 'node:fs'

const CSS_FILE_RE = /\.css$/i
const SUPPORTS_PRELUDE_RE = /^@supports\b/i
const SPACES_RE = /\s+/g
const COMMENTS_RE = /\/\*[\s\S]*?\*\//g
// An unquoted `url(`, whose contents may hold any brace or semicolon.
const URL_OPEN_RE = /^url\([^'"\s]/i

export type CssNode = { text: string } | { prelude: string, body: CssNode[] }

// Parses a stylesheet into text runs and `{ ... }` blocks while skipping comments, quoted strings, escapes and unquoted `url()`.
export function parseCssBlocks(css: string): CssNode[] {
  let at = 0
  const read = (depth: number): CssNode[] => {
    const nodes: CssNode[] = []
    let start = at
    let statement = at

    while (at < css.length) {
      const ch = css[at]!
      if (ch === '/' && css[at + 1] === '*') {
        const end = css.indexOf('*/', at + 2)
        at = end === -1 ? css.length : end + 2
      }
      else if (ch === '"' || ch === '\'') {
        at++
        while (at < css.length && css[at] !== ch && css[at] !== '\n')
          at += css[at] === '\\' ? 2 : 1
        at++
      }
      else if ((ch === 'u' || ch === 'U') && URL_OPEN_RE.test(css.slice(at, at + 5))) {
        const end = css.indexOf(')', at + 4)
        at = end === -1 ? css.length : end + 1
      }
      else if (ch === '\\') {
        at += 2
      }
      else if (ch === ';') {
        at++
        statement = at
      }
      else if (ch === '{') {
        if (statement > start)
          nodes.push({ text: css.slice(start, statement) })
        const prelude = css.slice(statement, at)
        at++
        const body = read(depth + 1)
        nodes.push({ prelude, body })
        start = at
        statement = at
      }
      else if (ch === '}' && depth > 0) {
        if (at > start)
          nodes.push({ text: css.slice(start, at) })
        at++
        return nodes
      }
      else {
        at++
      }
    }

    if (at > start)
      nodes.push({ text: css.slice(start) })
    return nodes
  }
  return read(0)
}

export function printCssBlocks(nodes: readonly CssNode[]): string {
  return nodes.map(node => 'text' in node ? node.text : `${node.prelude}{${printCssBlocks(node.body)}}`).join('')
}

function isAtRule(node: { prelude: string }): boolean {
  return node.prelude.replace(COMMENTS_RE, '').trim().startsWith('@')
}

// Normalizes the key by which sibling blocks merge: an `@supports` condition, or a nested rule's selector inside a rule.
function mergeKey(node: CssNode, inRule: boolean): string | undefined {
  if ('text' in node)
    return undefined
  const prelude = node.prelude.replace(COMMENTS_RE, '').trim().replace(SPACES_RE, ' ')
  if (SUPPORTS_PRELUDE_RE.test(prelude))
    return prelude.replace(SUPPORTS_PRELUDE_RE, '@supports')
  return inRule && !prelude.startsWith('@') && !prelude.endsWith(':') ? prelude : undefined
}

function appendBody(into: CssNode[], from: CssNode[]): void {
  const last = into.findLast(node => !('text' in node) || node.text.replace(COMMENTS_RE, '').trim() !== '')
  if (last !== undefined && 'text' in last && !last.text.replace(COMMENTS_RE, '').trim().endsWith(';'))
    into.push({ text: ';' })
  into.push(...from)
}

function mergeNodes(nodes: CssNode[], inRule: boolean): CssNode[] {
  const out: CssNode[] = []
  let previous: { prelude: string, body: CssNode[] } | undefined

  for (const node of nodes) {
    if ('text' in node) {
      out.push(node)
      if (!inRule && node.text.replace(COMMENTS_RE, '').trim() !== '')
        previous = undefined
      continue
    }
    const key = mergeKey(node, inRule)
    if (key !== undefined && previous !== undefined && mergeKey(previous, inRule) === key) {
      appendBody(previous.body, node.body)
      continue
    }
    out.push(node)
    previous = key === undefined ? undefined : node
  }

  return out.map(node => 'text' in node ? node : { prelude: node.prelude, body: mergeNodes(node.body, inRule || !isAtRule(node)) })
}

/** Merges consecutive `@supports` blocks with identical conditions (and nested same-selector rules inside a rule) so Bun's CSS bundler keeps every declaration. */
export function mergeSupportsCss(css: string): string {
  return css.includes('{') ? printCssBlocks(mergeNodes(parseCssBlocks(css), false)) : css
}

/** Wraps client BunPlugins so CSS returned by any plugin (e.g. `bun-plugin-tailwind`) is merged before Bun lowers nesting, and adds a fallback loader for plain CSS files. */
export function mergingSupports(plugins: readonly BunPlugin[]): BunPlugin[] {
  const wrapped = plugins.map((plugin): BunPlugin => ({
    ...plugin,
    setup(build) {
      const onLoad: PluginBuilder['onLoad'] = (constraints, callback) => build.onLoad(constraints, async (args) => {
        const result = await callback(args)
        if (result && 'contents' in result && typeof result.contents === 'string' && (result.loader === 'css' || (result.loader === undefined && CSS_FILE_RE.test(args.path))))
          return { ...result, contents: mergeSupportsCss(result.contents) }
        return result
      })
      return plugin.setup(new Proxy(build, {
        get(target, key, receiver) {
          if (key === 'onLoad')
            return onLoad
          const value: unknown = Reflect.get(target, key, receiver)
          return typeof value === 'function' ? value.bind(target) : value
        },
      }))
    },
  }))

  const plain: BunPlugin = {
    name: 'prunelle-merge-supports',
    setup(build) {
      build.onLoad({ filter: CSS_FILE_RE }, async ({ path }) => {
        if (!existsSync(path))
          return undefined
        const css = await Bun.file(path).text()
        const merged = mergeSupportsCss(css)
        return merged === css ? undefined : { contents: merged, loader: 'css' }
      })
    },
  }

  return [...wrapped, plain]
}
