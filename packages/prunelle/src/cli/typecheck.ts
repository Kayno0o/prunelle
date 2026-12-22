// The app's typecheck, shared by `prunelle check` and `prunelle dev`: `bun check` first, else the app's or the PATH's tsgo or tsc.

import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'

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
// tsc and tsgo print `src/a.tsx(12,16): error TS2322: message`; `bun check --aot` also prints `warning TS100098: ...`.
const TSC_ERROR_RE = /^(.+?)\((\d+),(\d+)\): error (TS\d+: .+)$/gm
const AOT_WARNING_RE = /^(.+?)\((\d+),(\d+)\): warning (TS\d+: .+)$/gm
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

interface AotExplainEntry {
  level?: unknown
  file?: unknown
  line?: unknown
  column?: unknown
  why?: unknown
  message?: unknown
  fix?: unknown
  inDependency?: unknown
}

function parseJsonFile<T>(file: string): T | undefined {
  if (!existsSync(file))
    return undefined
  try {
    return Bun.JSONC.parse(readFileSync(file, 'utf8')) as T
  }
  catch {
    return undefined
  }
}

function workspaceRootFor(root: string): string {
  let dir = resolve(root)
  for (;;) {
    const pkg = parseJsonFile<{ workspaces?: unknown }>(join(dir, 'package.json'))
    if (pkg?.workspaces !== undefined)
      return dir
    const parent = dirname(dir)
    if (parent === dir)
      return resolve(root)
    dir = parent
  }
}

function readTsconfigPaths(tsconfigPath: string, root: string): Record<string, string[]> {
  const merged: Record<string, string[]> = {}
  const visited = new Set<string>()
  const visit = (file: string): void => {
    const abs = resolve(file)
    if (visited.has(abs))
      return
    visited.add(abs)
    const parsed = parseJsonFile<{ extends?: string | string[], compilerOptions?: { paths?: Record<string, string[]> } }>(abs)
    if (parsed === undefined)
      return
    const dir = dirname(abs)
    const bases = typeof parsed.extends === 'string' ? [parsed.extends] : Array.isArray(parsed.extends) ? parsed.extends : []
    for (const base of bases) {
      if (base.startsWith('.')) {
        const next = resolve(dir, base)
        visit(existsSync(next) ? next : `${next}.json`)
      }
    }
    if (parsed.compilerOptions?.paths !== undefined) {
      for (const [key, targets] of Object.entries(parsed.compilerOptions.paths)) {
        merged[key] = targets.map((t) => {
          const rel = relative(root, resolve(dir, t)).replaceAll('\\', '/')
          return rel.startsWith('.') ? rel : `./${rel}`
        })
      }
    }
  }
  visit(tsconfigPath)
  return merged
}

const SCHEME_URI_RE = /^[a-zA-Z][\w+.-]*:/

function appRelPath(root: string, wsRoot: string, file: string, skipFiles?: ReadonlySet<string>): string | undefined {
  if (SCHEME_URI_RE.test(file) && !isAbsolute(file))
    return undefined
  const abs = isAbsolute(file) ? file : resolve(root, file)
  if (skipFiles !== undefined && skipFiles.has(abs))
    return undefined
  const wsRel = relative(wsRoot, abs).replaceAll('\\', '/')
  if (wsRel === '' || wsRel.startsWith('..') || wsRel.includes('/node_modules/') || wsRel.startsWith('node_modules/'))
    return undefined
  return relative(root, abs).replaceAll('\\', '/')
}

/** Runs Bun 1.5's `bun check --aot --explain=json` on the app's entry files, reporting AOT errors and in-loop slow-path warnings belonging to the app. */
export async function runAotCheck(root: string, entries: readonly string[]): Promise<{ run: TypecheckRun, errors: string[], warnings: string[] }> {
  if (entries.length === 0)
    return { run: { ran: false, reason: 'no entry files to check for AOT' }, errors: [], warnings: [] }
  const wsRoot = workspaceRootFor(root)
  const tsconfigPath = join(root, 'tsconfig.json')
  const suffix = `${process.pid}-${Math.random().toString(36).slice(2, 8)}`
  // Bun's AOT check skips exported functions nothing calls; a temporary synthetic entry imports every route/config module and reaches its exported functions.
  const entryName = `.prunelle-aot-check-${suffix}.ts`
  const entryPath = join(root, entryName)
  // `bun check --aot` does not load BunPlugins, so virtual `~icons/*` imports need a typed stub mapped via a temporary tsconfig.
  const iconsStubName = `.prunelle-aot-icons-${suffix}.ts`
  const iconsStubPath = join(root, iconsStubName)
  const aotTsconfigName = `.prunelle-aot-tsconfig-${suffix}.json`
  const aotTsconfigPath = join(root, aotTsconfigName)
  const lines: string[] = []
  entries.forEach((file, i) => {
    const rel = relative(root, file).replaceAll('\\', '/').replace(/\.tsx?$/, '')
    const spec = rel.startsWith('.') ? rel : `./${rel}`
    lines.push(`import * as m${i} from ${JSON.stringify(spec)}`)
  })
  lines.push(`const mods = [${entries.map((_, i) => `m${i}`).join(', ')}]`)
  lines.push('for (const mod of mods) { for (const v of Object.values(mod)) { if (typeof v === "function") (v as (...a: never[]) => unknown)() } }')
  writeFileSync(entryPath, `${lines.join('\n')}\n`)
  writeFileSync(iconsStubPath, 'export default { viewBox: "0 0 24 24", width: "24", height: "24", body: "" }\n')
  const hasTsconfig = existsSync(tsconfigPath)
  const paths = hasTsconfig ? readTsconfigPaths(tsconfigPath, root) : {}
  paths['~icons/*'] ??= [`./${iconsStubName}`]
  writeFileSync(aotTsconfigPath, JSON.stringify({
    ...(hasTsconfig ? { extends: './tsconfig.json' } : {}),
    compilerOptions: { paths },
  }))
  const skipFiles = new Set([resolve(entryPath), resolve(iconsStubPath)])
  let res: { code: number, out: string }
  try {
    const cmd = [process.execPath, 'check', '--no-script', '--aot', '--explain=json', '-p', aotTsconfigPath, entryName]
    res = await spawnText(cmd, root)
  }
  finally {
    rmSync(entryPath, { force: true })
    rmSync(iconsStubPath, { force: true })
    rmSync(aotTsconfigPath, { force: true })
  }
  const errors: string[] = []
  const warnings: string[] = []
  const nonJsonLines: string[] = []
  for (const line of res.out.split(LINE_BREAK_RE)) {
    const trimmed = line.trim()
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const entry = JSON.parse(trimmed) as AotExplainEntry
        if (entry.level === 'warn' && entry.inDependency !== true && typeof entry.file === 'string' && typeof entry.line === 'number' && typeof entry.column === 'number' && typeof entry.message === 'string') {
          const rel = appRelPath(root, wsRoot, entry.file, skipFiles)
          if (rel !== undefined) {
            const code = typeof entry.why === 'string' ? entry.why : 'slow-path'
            const fix = typeof entry.fix === 'string' && entry.fix !== '' ? `: ${entry.fix}` : ''
            warnings.push(`${rel}:${entry.line}:${entry.column}: warning: [aot/${code}] ${entry.message}${fix}`)
          }
        }
        continue
      }
      catch {
        nonJsonLines.push(line)
        continue
      }
    }
    nonJsonLines.push(line)
  }
  const rawText = nonJsonLines.join('\n').trim()
  for (const [, file, line, col, message] of rawText.matchAll(AOT_WARNING_RE)) {
    const rel = appRelPath(root, wsRoot, file!, skipFiles)
    if (rel !== undefined)
      warnings.push(`${rel}:${line}:${col}: warning: [aot] ${message}`)
  }
  if (res.code !== 0) {
    for (const err of typeErrors(rawText, root)) {
      if (err.file === undefined || appRelPath(root, wsRoot, err.file, skipFiles) !== undefined)
        errors.push(formatTypecheckError(err))
    }
  }
  return { run: { ran: true, tool: 'bun check --aot' }, errors, warnings }
}
