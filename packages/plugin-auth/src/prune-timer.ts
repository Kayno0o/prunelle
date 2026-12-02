// The periodic prune of expired sessions and links: one timer per server the plugin runs on, since `prunelle dev` starts the next server before it shuts the previous one down.

export interface PruneTimers {
  /** Starts a timer for one server, returning its stop, or nothing when pruning is off. */
  start: () => (() => void) | undefined
  stopAll: () => void
}

export function createPruneTimers(intervalMs: number | undefined, prune: () => void): PruneTimers {
  const timers = new Set<ReturnType<typeof setInterval>>()
  return {
    start() {
      if (intervalMs === undefined || intervalMs <= 0)
        return undefined
      const timer = setInterval(prune, intervalMs)
      timer.unref?.()
      timers.add(timer)
      return () => {
        clearInterval(timer)
        timers.delete(timer)
      }
    },
    stopAll() {
      for (const timer of timers)
        clearInterval(timer)
      timers.clear()
    },
  }
}
