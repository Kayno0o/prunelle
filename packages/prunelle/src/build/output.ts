// The output folder's life: a build writes into a stage beside it, and swaps the stage in only once every step passed.

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { relPosix } from './files'

/** The file prunelle writes into each folder it builds, so a later build knows the folder is its own to replace. */
export const OUTPUT_MARKER = '.prunelle-output'

/** Throws unless `outDir` is missing, empty, or a folder prunelle built: replacing it must never delete someone's files. */
export function assertOwnOutDir(root: string, outDir: string): void {
  if (!existsSync(outDir))
    return
  const names = new Set(readdirSync(outDir))
  if (names.size === 0 || names.has(OUTPUT_MARKER))
    return
  // A build made before the marker existed: a server build's manifest beside its server/ folder, or a static export's default `_pru/` (or kay v2's `_kay/`) folder.
  if ((names.has('manifest.json') && names.has('server')) || names.has('_pru') || names.has('_kay'))
    return
  throw new Error(`prunelle build: refusing to replace "${relPosix(root, outDir)}": it holds files prunelle did not build. Delete it, or set \`outDir\` in prunelle.config.ts to a folder of its own.`)
}

/** The stage folder a build writes into, beside `finalOutDir` so a rename swaps it in. */
export function stageDirFor(finalOutDir: string, suffix: string): string {
  return join(dirname(finalOutDir), `.${basename(finalOutDir)}.stage-${suffix}`)
}

// The pid, then the process's start time where the system tells it, as `processSuffix()` writes them.
const OWNER_RE = /^(\d+)(?:\.(\d+))?-/

/** When process `pid` started, in clock ticks since boot, as Linux's `/proc` tells it; undefined elsewhere, or once the process is gone. */
function processStart(pid: number): string | undefined {
  let stat: string
  try {
    stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
  }
  catch {
    return undefined
  }
  // The command name, in parentheses, may hold spaces: the fields after it start with the 3rd, the state, so the 22nd, the start time, is the 20th of them.
  return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]
}

let ownStart: string | undefined | null = null

/** A suffix naming the running process first, with its start time, so a later build can tell a dead build's leftovers from a live one's, even once the pid is reused. */
export function processSuffix(): string {
  if (ownStart === null)
    ownStart = processStart(process.pid)
  return `${process.pid}${ownStart === undefined ? '' : `.${ownStart}`}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
}

function isAlive(pid: number, start: string | undefined): boolean {
  try {
    process.kill(pid, 0)
  }
  catch {
    // Gone, or `EPERM`: the pid belongs to another user now, so not to a build of this one.
    return false
  }
  if (start === undefined)
    return true
  // A pid another process took since, or one from another pid namespace, as a build in a sandbox has, started at another time.
  const current = processStart(pid)
  return current === undefined || current === start
}

/** Removes the folders under `parent` whose name starts with `prefix` (or any of `prefix`) then a process suffix, when that process has died. */
export function removeDeadProcessDirs(parent: string, prefix: string | readonly string[]): void {
  if (!existsSync(parent))
    return
  const prefixes = typeof prefix === 'string' ? [prefix] : prefix
  for (const name of readdirSync(parent)) {
    const matched = prefixes.find(p => name.startsWith(p))
    const owner = matched === undefined ? null : OWNER_RE.exec(name.slice(matched.length))
    if (owner === null || isAlive(Number(owner[1]), owner[2]))
      continue
    try {
      rmSync(join(parent, name), { recursive: true, force: true })
    }
    catch (error) {
      // A folder another user's build left, such as one run with sudo, is not this user's to delete.
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'EACCES' && code !== 'EPERM')
        throw error
    }
  }
}

/** Removes the stage and backup folders a killed build left beside `finalOutDir`. */
export function removeStaleStages(finalOutDir: string): void {
  const base = basename(finalOutDir)
  removeDeadProcessDirs(dirname(finalOutDir), [`.${base}.stage-`, `.${base}.prev-`])
}

/** Marks `stageDir` as prunelle's output and renames it to `finalOutDir`, putting the previous folder back if the rename fails. */
export function swapStage(stageDir: string, finalOutDir: string, suffix: string): void {
  writeFileSync(join(stageDir, OUTPUT_MARKER), 'Built by prunelle. The next prunelle build replaces this folder.\n')
  if (!existsSync(finalOutDir)) {
    mkdirSync(dirname(finalOutDir), { recursive: true })
    renameSync(stageDir, finalOutDir)
    return
  }
  const backupDir = join(dirname(finalOutDir), `.${basename(finalOutDir)}.prev-${suffix}`)
  renameSync(finalOutDir, backupDir)
  try {
    renameSync(stageDir, finalOutDir)
  }
  catch (err) {
    renameSync(backupDir, finalOutDir)
    throw err
  }
  rmSync(backupDir, { recursive: true, force: true })
}
