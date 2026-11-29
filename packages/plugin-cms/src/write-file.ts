// Crash-safe entry writes: exclusive create for new entries, temp file plus rename for updates.

import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

function errorCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException).code
}

/** Creates `file` only if nothing is there yet; returns `exists` when another create won the slug. */
export function createEntryFile(file: string, content: string): 'created' | 'exists' {
  mkdirSync(dirname(file), { recursive: true })
  try {
    writeFileSync(file, content, { encoding: 'utf8', flag: 'wx' })
    return 'created'
  }
  catch (err) {
    if (errorCode(err) === 'EEXIST')
      return 'exists'
    throw err
  }
}

/** Replaces `file` through a temp file in the same folder, so a crash never leaves a half-written entry. */
export function replaceEntryFile(file: string, content: string): void {
  let target = file
  try {
    // A symlinked entry keeps its link: the rename lands on the real file.
    target = realpathSync(file)
  }
  catch (err) {
    if (errorCode(err) !== 'ENOENT')
      throw err
  }
  mkdirSync(dirname(target), { recursive: true })
  const tmp = join(dirname(target), `.${randomUUID()}.tmp`)
  try {
    writeFileSync(tmp, content, { encoding: 'utf8', flag: 'wx' })
    try {
      chmodSync(tmp, statSync(target).mode & 0o777)
    }
    catch (err) {
      if (errorCode(err) !== 'ENOENT')
        throw err
    }
    renameSync(tmp, target)
  }
  catch (err) {
    rmSync(tmp, { force: true })
    throw err
  }
}

/** Reads the current source of an entry for in-place frontmatter edits; undefined when there is no file yet. */
export function readEntrySource(file: string): string | undefined {
  return existsSync(file) ? readFileSync(file, 'utf8') : undefined
}
