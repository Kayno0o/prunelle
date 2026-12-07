// The app's typecheck, shared by `prunelle check` and `prunelle dev`: `bun check` first, else the app's or the PATH's tsgo or tsc.

import { existsSync } from 'node:fs'
import { join } from 'node:path'

/** Whether the app was typechecked, with which tool, or why it was not. */
export type TypecheckRun = { ran: true, tool: string } | { ran: false, reason: string }

export interface TypecheckError {
  file?: string | undefined
  line?: number | undefined
  col?: number | undefined
  message: string
}

// `bun check` prints `<error file="src/a.tsx" line="12" column="16" code="TS2322">`, the message, then its source and related blocks.
const BUN_CHECK_ERROR_RE = /<error(?: file="([^"]*)" line="(\d+)" column="(\d+)")?[^>]*>\n([\s\S]*?)\n(?:<source>|<related|<\/error>)/g
// tsc and tsgo print `src/a.tsx(12,16): error TS2322: message`.
const TSC_ERROR_RE = /^(.+?)\((\d+),(\d+)\): error (TS\d+: .+)$/gm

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

/** Each error in a typecheck's output, or the whole output as one error when no format matches. */
export function typeErrors(output: string): TypecheckError[] {
  const errors: TypecheckError[] = []
  for (const [, file, line, col, message] of output.matchAll(BUN_CHECK_ERROR_RE))
    errors.push({ file, line: line === undefined ? undefined : Number(line), col: col === undefined ? undefined : Number(col), message: message! })
  for (const [, file, line, col, message] of output.matchAll(TSC_ERROR_RE))
    errors.push({ file, line: Number(line), col: Number(col), message: message! })
  return errors.length > 0 ? errors : [{ message: output }]
}

export function formatTypecheckError({ file, line, col, message }: TypecheckError): string {
  return file === undefined ? `error: ${message}` : `${file}:${line}:${col}: error: ${message}`
}
