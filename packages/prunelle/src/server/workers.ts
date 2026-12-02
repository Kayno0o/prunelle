// `prunelle start --workers <n>`: n processes of `prunelle start` listening on one port with SO_REUSEPORT, the kernel spreading connections across them.
// The primary serves nothing: it gives the workers one signing secret, passes a stop signal on to them, and starts again one that dies.

import process from 'node:process'

/** `<index>/<count>` in a worker's environment; its absence means the process serves alone. */
export const WORKER_ENV = 'PRUNELLE_WORKER'
/** The secret every worker signs with when the app sets none, so a form one rendered is accepted by the others. */
export const WORKERS_SECRET_ENV = 'PRUNELLE_WORKERS_SECRET'

const SIGNALS = ['SIGTERM', 'SIGINT', 'SIGHUP'] as const
// A worker dying this soon after it started never served: starting it again would loop on the same error.
const STARTUP_MS = 5000
const RESTART_DELAY_MS = 1000
const WORKER_RE = /^(\d+)\/(\d+)$/

/** This process's place among the workers of a `prunelle start --workers`, or undefined when it serves alone. */
export function workerOf(env: Record<string, string | undefined> = process.env): { index: number, count: number } | undefined {
  const match = WORKER_RE.exec(env[WORKER_ENV] ?? '')
  return match === null ? undefined : { index: Number(match[1]), count: Number(match[2]) }
}

/** The count `--workers` asks for, a whole number from 1 or `auto` for one per CPU core; undefined when it is neither. */
export function parseWorkers(value: string, cores: number = navigator.hardwareConcurrency): number | undefined {
  if (value === 'auto')
    return Math.max(1, cores)
  const count = Number(value)
  return Number.isInteger(count) && count >= 1 ? count : undefined
}

export interface PerProcessInput {
  store: string | undefined
  /** Limiters counting in the process's memory, the plugins' and routes' ones. */
  limiters: number
  actionsRateLimited: boolean
  cachedRoutes: boolean
  plugins: readonly { perProcess?: string | undefined }[]
}

/** What each process keeps alone when several serve the app with no `store`, one clause each. */
export function perProcessState(input: PerProcessInput): string[] {
  if (input.store !== undefined)
    return []
  const clauses: string[] = []
  if (input.limiters > 0 || input.actionsRateLimited)
    clauses.push('each counts rate limits alone, so a client gets its limit once per process')
  if (input.cachedRoutes)
    clauses.push('invalidateCache() drops a cached page in the process that ran it only')
  for (const plugin of input.plugins) {
    if (plugin.perProcess !== undefined)
      clauses.push(plugin.perProcess)
  }
  return clauses
}

export interface SuperviseOptions {
  count: number
  /** What each worker runs: this `prunelle start` again, which reads its place from `PRUNELLE_WORKER`. The others start once the first has written to stdout, which it does once it listens. */
  command: string[]
  env?: Record<string, string | undefined> | undefined
  log?: ((message: string) => void) | undefined
  /** @internal How long after its start a worker's exit counts as a failure to start (5 s). */
  startupMs?: number | undefined
  /** @internal How long a worker that died waits before it starts again (1 s). */
  restartDelayMs?: number | undefined
}

export interface Supervisor {
  /** Passes `signal` on to every worker and starts none again. */
  stop: (signal?: typeof SIGNALS[number]) => void
  /** The highest exit code of the workers, once the last has exited after a stop. */
  exited: Promise<number>
}

/** Starts the first worker, the others once it listens, starts again one that dies after it served, and stops them all on SIGTERM, SIGINT or SIGHUP, or when one fails to start. */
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

  // `onReady` runs on the worker's first output: a config that fails to load is then reported by one worker, not by each.
  const start = (index: number, onReady?: () => void): void => {
    const startedAt = Date.now()
    const worker = Bun.spawn(options.command, {
      env: { ...env, [WORKER_ENV]: `${index}/${options.count}`, ...(secret === undefined ? {} : { [WORKERS_SECRET_ENV]: secret }) },
      stdio: ['ignore', onReady === undefined ? 'inherit' : 'pipe', 'inherit'],
    })
    workers.set(index, worker)
    if (onReady !== undefined && worker.stdout instanceof ReadableStream)
      void forward(worker.stdout, onReady)
    void worker.exited.then((code) => {
      workers.delete(index)
      if (stopping) {
        exitCode = Math.max(exitCode, code)
        return settle()
      }
      if (Date.now() - startedAt < (options.startupMs ?? STARTUP_MS)) {
        log(`prunelle start: worker ${index} exited with code ${code} as it started, so every worker is stopped: its error is above`)
        exitCode = Math.max(code, 1)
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
  start(1, () => {
    for (let index = 2; index <= options.count && !stopping; index++)
      start(index)
  })
  return { stop, exited }
}

async function forward(stream: ReadableStream<Uint8Array>, onReady: () => void): Promise<void> {
  let ready = false
  for await (const chunk of stream) {
    process.stdout.write(chunk)
    if (!ready) {
      ready = true
      onReady()
    }
  }
}
