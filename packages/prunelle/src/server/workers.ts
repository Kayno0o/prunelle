// `prunelle start --workers <n>`: n processes of `prunelle start` listening on one port with SO_REUSEPORT, the kernel spreading connections across them.
// The primary serves nothing: it gives the workers one signing secret, passes a stop signal on to them, and starts again one that dies after it listened.
// Each worker tells the primary it listens over the IPC channel Bun opens between them, and stops when that channel closes, as it does when the primary is killed.

import process from 'node:process'

/** `<index>/<count>` in a worker's environment; its absence means the process serves alone. */
export const WORKER_ENV = 'PRUNELLE_WORKER'
/** The secret every worker signs with when the app sets none, so a form one rendered is accepted by the others. */
export const WORKERS_SECRET_ENV = 'PRUNELLE_WORKERS_SECRET'

/** What a worker sends the primary once it listens. */
export const READY_MESSAGE = 'prunelle:ready'

const SIGNALS = ['SIGTERM', 'SIGINT', 'SIGHUP'] as const
const RESTART_DELAY_MS = 1000
const WORKER_RE = /^(\d+)\/(\d+)$/

/** This process's place among the workers of a `prunelle start --workers`, or undefined when it serves alone. */
export function workerOf(env: Record<string, string | undefined> = process.env): { index: number, count: number } | undefined {
  const match = WORKER_RE.exec(env[WORKER_ENV] ?? '')
  return match === null ? undefined : { index: Number(match[1]), count: Number(match[2]) }
}

/** In a worker: stops it the way SIGTERM does once the primary is gone, whose stop signal would never come, and SO_REUSEPORT would let a new primary's workers share the port with it. */
export function followPrimary(): void {
  process.once('disconnect', () => process.kill(process.pid, 'SIGTERM'))
}

/** In a worker: tells the primary it listens, so a later exit is a crash to recover from rather than a failure to start. */
export function reportListening(): void {
  process.send?.(READY_MESSAGE)
}

/** The count `--workers` asks for, a whole number from 1 or `auto` for one per CPU core; undefined when it is neither. */
export function parseWorkers(value: string, cores: number = navigator.hardwareConcurrency): number | undefined {
  if (value === 'auto')
    return Math.max(1, cores)
  const count = Number(value)
  return Number.isInteger(count) && count >= 1 ? count : undefined
}

const RATE_LIMIT_CLAUSE = 'each counts rate limits alone, so a client gets its limit once per process'

export interface PerProcessInput {
  store: string | undefined
  /** Limiters counting in the process's memory, with or without a `store`: the app's own `createRateLimitStore()` ones and the unnamed ones of plugins. */
  limiters: number
  actionsRateLimited: boolean
  cachedRoutes: boolean
  plugins: readonly { perProcess?: string | undefined }[]
}

/** What each process keeps alone when several serve the app, one clause each: a `store` shares the named limiters and the cache, and a plugin's clause says what it still keeps once one is set. */
export function perProcessState(input: PerProcessInput): string[] {
  const clauses: string[] = []
  const shared = input.store !== undefined
  if (shared ? input.limiters > 0 : input.limiters > 0 || input.actionsRateLimited)
    clauses.push(RATE_LIMIT_CLAUSE)
  if (!shared && input.cachedRoutes)
    clauses.push('invalidateCache() drops a cached page in the process that ran it only')
  for (const plugin of input.plugins) {
    if (plugin.perProcess !== undefined)
      clauses.push(plugin.perProcess)
  }
  return clauses
}

export interface SuperviseOptions {
  count: number
  /** What each worker runs: this `prunelle start` again, which reads its place from `PRUNELLE_WORKER` and sends `READY_MESSAGE` once it listens. The others start once the first has. */
  command: string[]
  env?: Record<string, string | undefined> | undefined
  log?: ((message: string) => void) | undefined
  /** @internal How long a worker that died waits before it starts again (1 s). */
  restartDelayMs?: number | undefined
}

export interface Supervisor {
  /** Passes `signal` on to every worker and starts none again. */
  stop: (signal?: typeof SIGNALS[number]) => void
  /** The highest exit code of the workers, once the last has exited after a stop. */
  exited: Promise<number>
}

/** Starts the first worker, the others once it listens, starts again one that dies after it listened, and stops them all on SIGTERM, SIGINT or SIGHUP, or when one exits before it listens. */
export function superviseWorkers(options: SuperviseOptions): Supervisor {
  const env = options.env ?? process.env
  // A worker starting workers would start more on each restart, until the machine runs out of memory.
  if (workerOf(env) !== undefined)
    throw new Error(`prunelle: a worker of prunelle start --workers cannot start workers of its own: unset ${WORKER_ENV} in the environment that runs prunelle start`)
  const log = options.log ?? ((message: string) => console.error(message))
  const secret = env.PRUNELLE_FORM_SECRET || env.AUTH_SECRET ? undefined : Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex')
  const workers = new Map<number, Bun.Subprocess>()
  const timers = new Set<ReturnType<typeof setTimeout>>()
  let stopping = false
  let exitCode = 0
  let resolveExited!: (code: number) => void
  const exited = new Promise<number>(resolve => resolveExited = resolve)

  const settle = (): void => {
    if (stopping && workers.size === 0 && timers.size === 0) {
      for (const [signal, listener] of listeners)
        process.off(signal, listener)
      resolveExited(exitCode)
    }
  }

  const stop = (signal: typeof SIGNALS[number] = 'SIGTERM'): void => {
    stopping = true
    for (const timer of timers)
      clearTimeout(timer)
    timers.clear()
    for (const worker of workers.values())
      worker.kill(signal)
    settle()
  }

  // The others wait for the first to listen: a config that fails to load is then reported by one worker, not by each.
  let othersStarted = false
  const start = (index: number): void => {
    let listening = false
    const worker = Bun.spawn(options.command, {
      env: { ...env, [WORKER_ENV]: `${index}/${options.count}`, ...(secret === undefined ? {} : { [WORKERS_SECRET_ENV]: secret }) },
      stdio: ['ignore', 'inherit', 'inherit'],
      ipc: (message) => {
        if (message !== READY_MESSAGE)
          return
        listening = true
        if (othersStarted)
          return
        othersStarted = true
        for (let other = 2; other <= options.count && !stopping; other++)
          start(other)
      },
    })
    workers.set(index, worker)
    void worker.exited.then((code) => {
      workers.delete(index)
      if (stopping) {
        exitCode = Math.max(exitCode, code)
        return settle()
      }
      // Starting it again would fail the same way. Exit code 0 is a stop signal that reached the worker before the primary, as Ctrl-C does.
      if (!listening) {
        log(code === 0
          ? `prunelle start: worker ${index} stopped before it listened, so every worker is stopped`
          : `prunelle start: worker ${index} exited with code ${code} before it listened, so every worker is stopped: its error is above`)
        exitCode = code
        return stop()
      }
      log(`prunelle start: worker ${index} exited with code ${code}; starting it again`)
      const timer = setTimeout(() => {
        timers.delete(timer)
        start(index)
      }, options.restartDelayMs ?? RESTART_DELAY_MS)
      timers.add(timer)
    })
  }

  const listeners = SIGNALS.map(signal => [signal, () => stop(signal)] as const)
  for (const [signal, listener] of listeners)
    process.on(signal, listener)
  start(1)
  return { stop, exited }
}
