import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { gradeTask } from '../../../../evals/lib/verify'
import { initTaskWorkspace } from '../../../../evals/lib/workspace'
import { getTask } from '../../../../evals/tasks/index'

const tempDirs: string[] = []

/** Removes every workspace `gradeWorkspace` created; call it from `afterAll`. */
export function cleanEvalWorkspaces(): void {
  for (const dir of tempDirs.splice(0))
    rmSync(dir, { recursive: true, force: true })
}

/**
 * Scaffolds the task's workspace, deletes the scaffold paths in `remove`, writes `files` (path under the app root to
 * contents) over it and grades the result, the way `bun evals/run.ts init` then `grade` would.
 */
export async function gradeWorkspace(taskId: string, files: Record<string, string> = {}, remove: string[] = []) {
  const root = mkdtempSync(join(tmpdir(), `prunelle-eval-ref-${taskId.slice(0, 2)}-`))
  tempDirs.push(root)
  const dir = join(root, 'app')
  const task = getTask(taskId)
  initTaskWorkspace(task, dir)
  for (const path of remove)
    rmSync(join(dir, path), { recursive: true, force: true })
  for (const [path, contents] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), contents)
  }
  return await gradeTask(task, dir)
}
