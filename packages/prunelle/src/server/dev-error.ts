// What prunelle dev shows of a build error and of an error thrown while serving, in the terminal and on the page alike: the message, the code frame of the app's file, the app's frames, and prunelle's own frames folded away.

import { existsSync, readFileSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { codeFrame } from '../code-frame'

const PRUNELLE_DIR = `${resolve(import.meta.dir, '../..')}${sep}`
const STACK_LINE_RE = /^\s+at\s/
const FRAME_LOCATION_RE = /\(?([^\s()]+):(\d+):(\d+)\)?$/
const DIAGNOSTIC_RE = /^(?:\w*Error: )?(\S+?):(\d+):(\d+): error: /
const LINE_BREAK_RE = /\r?\n/
const LEADING_SPACE_RE = /^\s*/

export interface DevErrorView {
  message: string
  /** Where the error points in the app's files: as printed, relative to the folder `prunelle dev` runs in, and as `/_pru/open-editor` takes it. */
  at?: { file: string, line: number, src: string } | undefined
  frame?: string | undefined
  /** The stack frames of the app and its dependencies. */
  frames: string[]
  /** The frames inside prunelle, Node and Bun, folded away. */
  hidden: string[]
}

/** Reads an error's text, a compile error's `file:line:col: error:` header and code frame included; `root` resolves that header's path. */
export function devErrorView(text: string, root = process.cwd()): DevErrorView {
  const lines = text.split(LINE_BREAK_RE)
  const stackStart = lines.findIndex(line => STACK_LINE_RE.test(line))
  const head = stackStart === -1 ? lines : lines.slice(0, stackStart)
  const stack = stackStart === -1 ? [] : lines.slice(stackStart).filter(line => STACK_LINE_RE.test(line))
  const frames: string[] = []
  const hidden: string[] = []
  for (const line of stack)
    (isOwnFrame(line) ? hidden : frames).push(shortened(line.trim()))

  const diagnostic = DIAGNOSTIC_RE.exec(head[0] ?? '')
  if (diagnostic !== null) {
    const frame = head.slice(1).join('\n').trimEnd()
    return { message: head[0]!.slice(diagnostic[0].length), at: located(resolve(root, diagnostic[1]!), Number(diagnostic[2]), Number(diagnostic[3])), frame: frame === '' ? undefined : frame, frames, hidden }
  }
  const message = head.join('\n').trimEnd()
  for (const line of stack) {
    const location = FRAME_LOCATION_RE.exec(line)
    if (location === null || isOwnFrame(line) || location[1]!.includes(`${sep}node_modules${sep}`) || !isAbsolute(location[1]!))
      continue
    const source = existsSync(location[1]!) ? readFileSync(location[1]!, 'utf8').split(LINE_BREAK_RE) : undefined
    if (source === undefined)
      continue
    const at = located(location[1]!, Number(location[2]), Number(location[3]))
    return { message, at, frame: runtimeFrame(source, at.line, Number(location[3])), frames, hidden }
  }
  return { message, frames, hidden }
}

/** The error as the terminal prints it: what the page shows, prunelle's frames counted rather than listed. */
export function devErrorText(view: DevErrorView): string {
  const out = [view.message]
  if (view.at !== undefined)
    out.push(`  at ${view.at.file}:${view.at.line}`)
  if (view.frame !== undefined)
    out.push(view.frame)
  out.push(...view.frames.map(frame => `    ${frame}`))
  if (view.hidden.length > 0)
    out.push(`    (${view.hidden.length} prunelle frame${view.hidden.length === 1 ? '' : 's'} hidden)`)
  return out.join('\n')
}

const PAGE_CSS = 'body{margin:0;background:#fbfafc;color:#1f1d24;font:13px/1.5 Inter,"Segoe UI",Roboto,sans-serif}main{padding:2rem 2.5rem}h1{margin:0 0 .25rem;font-size:.85rem;font-weight:600;color:#a3262a}p{margin:0}.msg{font-size:1rem;font-weight:500;white-space:pre-wrap;overflow-wrap:anywhere}.file{display:flex;align-items:center;gap:.75rem;margin:1.25rem 0 .5rem;font-family:"JetBrains Mono",Menlo,Consolas,monospace}button{font:inherit;font-family:Inter,"Segoe UI",Roboto,sans-serif;min-height:2rem;padding:0 .75rem;border:1px solid #d9d4e0;border-radius:6px;background:#fff;color:#1f1d24;cursor:pointer}button:hover{background:#f3f0f7}pre{margin:0;padding:.75rem 1rem;border:1px solid #ece8f1;border-radius:8px;background:#fff;overflow-x:auto;font:12.5px/1.6 "JetBrains Mono",Menlo,Consolas,monospace}.frame{background:#fdf3f3;border-color:#f3d5d6}.stack{margin-top:1rem}details{margin-top:.75rem;color:#6b6575}summary{cursor:pointer;padding:.5rem 0}@media (max-width:40rem){main{padding:1.5rem 1rem}button,summary{min-height:44px}summary{display:flex;align-items:center}}details pre{margin-top:.5rem;color:#6b6575}.hint{margin-top:1.5rem;color:#6b6575}'
const PAGE_CSS_HASH = `sha256-${new Bun.CryptoHasher('sha256').update(PAGE_CSS).digest('base64')}`

/** The dev error page, with its own CSP: the dev server adds its reload script's hash, whose click handler opens the file in the editor. */
export function devErrorPage(view: DevErrorView, title: string): Response {
  const esc = Bun.escapeHTML
  const file = view.at === undefined
    ? ''
    : `<div class="file"><span>${esc(`${view.at.file}:${view.at.line}`)}</span><button type="button" data-pru-open data-pru-src="${esc(view.at.src)}">Open in editor</button></div>`
  const frame = view.frame === undefined ? '' : `<pre class="frame">${esc(view.frame)}</pre>`
  const frames = view.frames.length === 0 ? '' : `<pre class="stack">${esc(view.frames.join('\n'))}</pre>`
  const hidden = view.hidden.length === 0 ? '' : `<details><summary>${view.hidden.length} prunelle frame${view.hidden.length === 1 ? '' : 's'}</summary><pre>${esc(view.hidden.join('\n'))}</pre></details>`
  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>${PAGE_CSS}</style></head><body><main><h1>${esc(title)}</h1><p class="msg">${esc(view.message)}</p>${file}${frame}${frames}${hidden}<p class="hint">Save a fix and the page reloads.</p></main></body></html>`
  return new Response(html, {
    status: 500,
    headers: { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': `default-src 'self'; script-src 'self'; style-src '${PAGE_CSS_HASH}'` },
  })
}

function isOwnFrame(line: string): boolean {
  const path = FRAME_LOCATION_RE.exec(line)?.[1]
  return path === undefined || path.startsWith(PRUNELLE_DIR) || path.startsWith('node:') || path.startsWith('bun:') || path.includes(`${sep}node_modules${sep}prunelle${sep}`)
}

/** A path inside the folder dev runs in, relative to it as a terminal links it; any other as it is. */
function displayPath(path: string): string {
  const rel = relative(process.cwd(), path)
  return rel === '' || rel.startsWith('..') || isAbsolute(rel) ? path : rel
}

function shortened(frame: string): string {
  const path = FRAME_LOCATION_RE.exec(frame)?.[1]
  return path === undefined || !isAbsolute(path) ? frame : frame.replace(path, displayPath(path))
}

function located(path: string, line: number, col: number): { file: string, line: number, src: string } {
  return { file: displayPath(path), line, src: `${path}:${line}:${col}` }
}

// A stack's column counts in the compiled module, so it can fall past the end of the source line: the whole line is underlined then.
function runtimeFrame(source: readonly string[], line: number, col: number): string {
  const text = source[line - 1] ?? ''
  if (col <= text.length)
    return codeFrame(source, line, col)
  const indent = LEADING_SPACE_RE.exec(text)![0].length
  return codeFrame(source, line, indent + 1, text.length - indent)
}
