// The app's typecheck, shared by `prunelle check` and `prunelle dev`: `bun check` first, else the app's or the PATH's tsgo or tsc.

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/** Whether the app was typechecked, with which tool, or why it was not. */
export type TypecheckRun = { ran: true, tool: string } | { ran: false, reason: string }

export interface TypecheckError {
  file?: string | undefined
  line?: number | undefined
  col?: number | undefined
  message: string
  /** The line the error points at, a caret under its column. */
  frame?: string | undefined
}

// `bun check` prints `<error file="src/a.tsx" line="12" column="16" code="TS2322">`, the message, then its source and related blocks.
const BUN_CHECK_ERROR_RE = /<error(?: file="([^"]*)" line="(\d+)" column="(\d+)")?(?: code="([^"]*)")?[^>]*>\n([\s\S]*?)\n(?:<source>|<related|<\/error>)/g
// tsc and tsgo print `src/a.tsx(12,16): error TS2322: message`.
const TSC_ERROR_RE = /^(.+?)\((\d+),(\d+)\): error (TS\d+: .+)$/gm
const LINE_BREAK_RE = /\r?\n/

async function spawnText(cmd: string[], cwd: string): Promise<{ code: number, out: string }> {
  const proc = Bun.spawn(cmd, { cwd, stdout: 'pipe', stderr: 'pipe' })
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  return { code, out: (out + err).trim() }
}

/** Typechecks the app; `output` holds what the tool printed when it found errors. */
export async function runTypecheck(root: string): Promise<{ run: TypecheckRun, output?: string | undefined }> {
  const tsconfigPath = join(root, 'tsconfig.json')
  if (!existsSync(tsconfigPath))
    return { run: { ran: false, reason: 'the app has no tsconfig.json' } }
  const bunCheck = await spawnText([process.execPath, 'check', '--no-script', '-p', tsconfigPath], root)
  if (bunCheck.code === 0)
    return { run: { ran: true, tool: 'bun check' } }
  if (!bunCheck.out.includes('Script not found "check"') && !bunCheck.out.includes('Unknown command'))
    return { run: { ran: true, tool: 'bun check' }, output: bunCheck.out || `bun check exited with code ${bunCheck.code}` }
  const bin = [join(root, 'node_modules/.bin/tsgo'), join(root, 'node_modules/.bin/tsc'), 'tsgo', 'tsc'].find(c => c.includes('/') ? existsSync(c) : Bun.which(c) !== null)
  if (bin === undefined)
    return { run: { ran: false, reason: 'this Bun has no `bun check`, and neither tsgo nor tsc is installed' } }
  const proc = await spawnText([bin, '--noEmit', '-p', tsconfigPath], root)
  const run = { ran: true as const, tool: bin.includes('tsgo') ? 'tsgo' : 'tsc' }
  return proc.code === 0 ? { run } : { run, output: proc.out || `${bin} exited with code ${proc.code}` }
}

// The line an error points at, read from the app's file, and a caret under its column: `bun check` prints one only to an agent, tsc only to a terminal.
function frameAt(root: string, file: string, line: number, col: number): string | undefined {
  const path = join(root, file)
  const text = existsSync(path) ? readFileSync(path, 'utf8').split(LINE_BREAK_RE)[line - 1] : undefined
  if (text === undefined)
    return undefined
  const gutter = `${line} | `
  return `${gutter}${text}\n${' '.repeat(gutter.length)}${text.slice(0, col - 1).replace(/[^\t]/g, ' ')}^`
}

/** Each error in a typecheck's output, its line from the app's files under `root`, or the whole output as one error when no format matches. */
export function typeErrors(output: string, root?: string): TypecheckError[] {
  const errors: TypecheckError[] = []
  for (const [, file, line, col, code, message] of output.matchAll(BUN_CHECK_ERROR_RE))
    errors.push({ file, line: line === undefined ? undefined : Number(line), col: col === undefined ? undefined : Number(col), message: code === undefined ? message! : `${code}: ${message}` })
  for (const [, file, line, col, message] of output.matchAll(TSC_ERROR_RE))
    errors.push({ file, line: Number(line), col: Number(col), message: message! })
  if (errors.length === 0)
    return [{ message: output }]
  if (root !== undefined) {
    for (const error of errors)
      error.frame = error.file === undefined ? undefined : frameAt(root, error.file, error.line!, error.col!)
  }
  return errors
}

/** An error in the `file:line:col: error: message` form of prunelle's own, its source lines below it. */
export function formatTypecheckError({ file, line, col, message, frame }: TypecheckError): string {
  const head = file === undefined ? `error: ${message}` : `${file}:${line}:${col}: error: ${message}`
  return frame === undefined ? head : `${head}\n${frame}`
}
