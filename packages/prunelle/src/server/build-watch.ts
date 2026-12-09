// What the primary of `prunelle start` watches: the rename a `prunelle build` swaps its output in with, which starts the rolling of the workers onto the new build.

import { existsSync, readdirSync, statSync, watch } from 'node:fs'
import { basename, dirname, join, relative } from 'node:path'

/** How long a swap may leave the outDir missing before the build in it is counted as lost. */
const SWAP_TIMEOUT_MS = 2000
const POLL_MS = 25

export interface BuildWatchOptions {
  root: string
  outDir: string
  /** A `--static` export has no manifest: the folder being back with files in it is the sign. */
  isStatic: boolean
  /** The first rename of a swap: the old build's files are going, so the workers hold requests until `onLanded` answers. */
  onSwapping: () => void
  /** A new build is in `outDir`; true once the workers serve it. */
  onLanded: () => Promise<boolean>
  /** The swap ended with no new build to serve, or the new one failed to load: the workers answer again. */
  onResume: (reason: string) => void
}

/** Watches the folder holding `outDir`, and calls back once per build that lands there. */
export function watchBuilds(options: BuildWatchOptions): { stop: () => void } {
  const { root, outDir, isStatic } = options
  const name = basename(outDir)
  const shown = relative(root, outDir) || '.'
  const landed = (): boolean => existsSync(join(outDir, 'manifest.json')) || (isStatic && existsSync(outDir) && readdirSync(outDir).length > 0)
  // Each build lands as a new folder, so its inode and birth time tell a new build from the one served, and a folder given the inode of a deleted one is still new.
  const folderId = (): string | undefined => {
    const stat = statSync(outDir, { throwIfNoEntry: false })
    return stat === undefined ? undefined : `${stat.ino}:${stat.birthtimeMs}`
  }
  let servedId = folderId()
  let busy = false
  let again = false
  let stopped = false

  async function awaitLanding(): Promise<boolean> {
    const deadline = Date.now() + SWAP_TIMEOUT_MS
    while (!landed() && !stopped && Date.now() < deadline)
      await Bun.sleep(POLL_MS)
    return landed()
  }

  async function swap(): Promise<void> {
    busy = true
    options.onSwapping()
    try {
      if (!await awaitLanding()) {
        servedId = undefined
        if (!stopped)
          options.onResume(isStatic ? `${shown}/ is missing or empty` : `${shown}/manifest.json is missing`)
        return
      }
      const id = folderId()
      if (id === servedId) {
        options.onResume('')
        return
      }
      if (await options.onLanded())
        servedId = id
    }
    finally {
      busy = false
      // The events of the swap just served come in late; only a build served already is left alone.
      if (again && !stopped) {
        again = false
        if (!landed() || folderId() !== servedId)
          void swap()
      }
    }
  }

  const watcher = watch(dirname(outDir), (_event, file) => {
    if (file !== name || stopped)
      return
    if (busy)
      again = true
    else
      void swap()
  })
  watcher.on('error', err => console.error(`prunelle start: stopped watching ${shown}/ for new builds: ${err.message}`))
  return {
    stop() {
      stopped = true
      watcher.close()
    },
  }
}
