import { rmSync } from 'node:fs'
import { resolve } from 'node:path'
import { median } from './format'

export interface CleanBuild {
  command: string[]
  cwd: string
  env?: Record<string, string>
  // Removed, relative to `cwd`, before each build, so every one is clean.
  outputs: string[]
  builds: number
}

// Clean builds, the wall seconds of the median of `builds`.
export async function timeClean({ command, cwd, env = {}, outputs, builds }: CleanBuild): Promise<number> {
  const walls: number[] = []

  for (let build = 0; build < builds; build++) {
    for (const output of outputs)
      rmSync(resolve(cwd, output), { recursive: true, force: true })

    const started = performance.now()
    const proc = Bun.spawn(command, { cwd, env: { ...process.env, ...env }, stdout: 'ignore', stderr: 'pipe' })
    const errors = await new Response(proc.stderr).text()

    if (await proc.exited !== 0)
      throw new Error(`${command.join(' ')} failed in ${cwd}:\n${errors}`)

    walls.push((performance.now() - started) / 1000)
  }

  return median(walls)
}
