// `prunelle start --workers <n>`: n processes of `prunelle start` listening on one port with SO_REUSEPORT, the kernel spreading connections across them.
// The primary serves nothing: it gives the workers one signing secret, passes a stop signal on to them, starts again one that dies after it listened, and rolls them onto a new build.
// Each worker tells the primary it listens over the IPC channel Bun opens between them, and stops when that channel closes, as it does when the primary is killed.

import { relative } from 'node:path'
import process from 'node:process'
import { watchBuilds } from './build-watch'

/** `<index>/<count>` in a worker's environment; its absence means the process serves alone. */
export const WORKER_ENV = 'PRUNELLE_WORKER'
const GENERATION_ENV = 'PRUNELLE_GENERATION'
/** Set on the first worker the primary starts, which checks no other process holds the port before it takes it with `reusePort`, since that would share it. */
const PORT_CHECK_ENV = 'PRUNELLE_PORT_CHECK'
/** The secret every worker signs with when the app sets none, so a form one rendered is accepted by the others. */
export const WORKERS_SECRET_ENV = 'PRUNELLE_WORKERS_SECRET'
/** The token the primary hands its workers: without it a worker believes no forwarded client address. */
export const FORWARD_TOKEN_ENV = 'PRUNELLE_FORWARD_TOKEN'

/** What a worker sends the primary once it listens. */
export const READY_MESSAGE = 'prunelle:ready'
/** What the primary tells a worker around a deploy: hold new requests while a build is swapped in, answer again when none comes, and hand what it holds to the new workers and stop once they listen. */
export const SWAPPING_MESSAGE = 'prunelle:swapping'
export const RESUME_MESSAGE = 'prunelle:resume'
export const RETIRE_MESSAGE = 'prunelle:retire'

const SIGNALS = ['SIGTERM', 'SIGINT', 'SIGHUP'] as const
const RESTART_DELAY_MS = 1000
const WORKER_RE = /^(\d+)\/(\d+)$/

/** This process's place among the workers of a `prunelle start --workers`, or undefined when it serves alone. */
export function workerOf(env: Record<string, string | undefined> = process.env): { index: number, count: number } | undefined {
  const match = WORKER_RE.exec(env[WORKER_ENV] ?? '')
  return match === null ? undefined : { index: Number(match[1]), count: Number(match[2]) }
}

/** True in a worker a new build started, as against one the primary started with the app: it says nothing the first generation has said. */
export function isRolledWorker(env: Record<string, string | undefined> = process.env): boolean {
  return (env[GENERATION_ENV] ?? '0') !== '0'
}

/** True in the worker that must find the port free: the first of the first generation. */
export function mustFindPortFree(env: Record<string, string | undefined> = process.env): boolean {
  return env[PORT_CHECK_ENV] === '1'
}

/** Throws `prunelle: port <n> is already in use ...` when a process holds the port; a plain bind fails against a `reusePort` one too, and a bind on loopback meets one on every interface. */
export function assertPortFree(port: number, hostname: string | undefined): void {
  try {
    Bun.listen({ port, hostname: hostname ?? '127.0.0.1', socket: { data() {} } }).stop(true)
  }
  catch {
    throw new Error(`prunelle: port ${port} is already in use: stop the process that serves it (another prunelle start, maybe) or give this one another port with --port or PORT`)
  }
}

/** In a worker: stops it the way SIGTERM does once the primary is gone, whose stop signal would never come, and SO_REUSEPORT would let a new primary's workers share the port with it. */
export function followPrimary(): void {
  process.once('disconnect', () => process.kill(process.pid, 'SIGTERM'))
}

/** The build a worker serves, which the primary watches for the next one. */
export interface ServingInfo {
  root: string
  outDir: string
  isStatic: boolean
}

const SERVING_TYPE = 'prunelle:serving'
/** What the primary answers `reportServing()` with once it watches the build. */
const WATCHING_MESSAGE = 'prunelle:watching'
/** How long a worker waits for that answer before it listens anyway. */
const WATCHING_TIMEOUT_MS = 5000

function isServingInfo(message: unknown): message is ServingInfo & { type: string } {
  return typeof message === 'object' && message !== null && (message as { type?: unknown }).type === SERVING_TYPE
}

/** In a worker: tells the primary which build it loaded and waits until it watches it, so a build that lands once this worker listens is never missed. */
export async function reportServing(serving: ServingInfo): Promise<void> {
  if (process.send === undefined)
    return
  const watching = Promise.withResolvers<void>()
  const onMessage = (message: unknown): void => {
    if (message === WATCHING_MESSAGE)
      watching.resolve()
  }
  process.on('message', onMessage)
  const timer = setTimeout(watching.resolve, WATCHING_TIMEOUT_MS)
  process.send({ type: SERVING_TYPE, ...serving })
  await watching.promise
  clearTimeout(timer)
  process.off('message', onMessage)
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
  /** @internal Where it says a new build is served (stdout). */
  announce?: ((message: string) => void) | undefined
}

export interface Supervisor {
  /** Passes `signal` on to every worker and starts none again. */
  stop: (signal?: typeof SIGNALS[number]) => void
  /** The highest exit code of the workers, once the last has exited after a stop. */
  exited: Promise<number>
  /** Starts a generation of workers on the build now in place, and once all listen, retires the old one, which finishes the requests it holds; false when the new one failed to start, and the old one keeps serving. */
  roll: () => Promise<boolean>
}

interface Generation {
  id: number
  workers: Map<number, Bun.Subprocess>
  /** The workers that told the primary they listen. */
  listening: Set<number>
  /** A generation still starting, to replace the serving one once all its workers listen. */
  candidate: boolean
  /** A generation that is gone or going: its exits are not crashes. */
  retired: boolean
  othersStarted: boolean
  ready?: ((ok: boolean) => void) | undefined
}

/** Starts the first worker, the others once it listens, starts again one that dies after it listened, and stops them all on SIGTERM, SIGINT or SIGHUP, or when one exits before it listens. `roll()` replaces them all by a new generation without a gap in listening. */
export function superviseWorkers(options: SuperviseOptions): Supervisor {
  const env = options.env ?? process.env
  // A worker starting workers would start more on each restart, until the machine runs out of memory.
  if (workerOf(env) !== undefined)
    throw new Error(`prunelle: a worker of prunelle start --workers cannot start workers of its own: unset ${WORKER_ENV} in the environment that runs prunelle start`)
  const log = options.log ?? ((message: string) => console.error(message))
  const secret = env.PRUNELLE_FORM_SECRET || env.AUTH_SECRET ? undefined : Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex')
  const forwardToken = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex')
  const live = new Set<Bun.Subprocess>()
  const timers = new Set<ReturnType<typeof setTimeout>>()
  let generations = 0
  const generation = (candidate: boolean): Generation => ({ id: generations++, workers: new Map(), listening: new Set(), candidate, retired: false, othersStarted: false })
  let serving = generation(false)
  let stopping = false
  let exitCode = 0
  let watching: { stop: () => void } | undefined
  let watchStarted = false
  let resolveExited!: (code: number) => void
  const exited = new Promise<number>(resolve => resolveExited = resolve)

  const settle = (): void => {
    if (stopping && live.size === 0 && timers.size === 0) {
      for (const [signal, listener] of listeners)
        process.off(signal, listener)
      resolveExited(exitCode)
    }
  }

  const stop = (signal: typeof SIGNALS[number] = 'SIGTERM'): void => {
    stopping = true
    watching?.stop()
    for (const timer of timers)
      clearTimeout(timer)
    timers.clear()
    for (const worker of live)
      worker.kill(signal)
    settle()
  }

  const tell = (gen: Generation, message: string): void => {
    for (const worker of gen.workers.values())
      worker.send(message)
  }

  const watch = (info: ServingInfo): void => {
    if (watchStarted || stopping)
      return
    watchStarted = true
    const shown = relative(info.root, info.outDir) || '.'
    watching = watchBuilds({
      ...info,
      onSwapping: () => tell(serving, SWAPPING_MESSAGE),
      onLanded: async () => {
        const rolled = await roll()
        if (rolled)
          (options.announce ?? ((message: string) => console.log(message)))(`prunelle start: serving the new build in ${shown}/`)
        else
          onResume(info, 'its error is above')
        return rolled
      },
      onResume: reason => onResume(info, reason),
    })
  }

  const onResume = (info: ServingInfo, reason: string): void => {
    if (reason !== '')
      log(`prunelle start: the build in ${relative(info.root, info.outDir) || '.'}/ failed to load, so the previous one keeps answering: ${reason}`)
    tell(serving, RESUME_MESSAGE)
  }

  // The others wait for the first to listen: a config that fails to load is then reported by one worker, not by each.
  const start = (gen: Generation, index: number): void => {
    const worker = Bun.spawn(options.command, {
      env: { ...env, [WORKER_ENV]: `${index}/${options.count}`, [GENERATION_ENV]: String(gen.id), [FORWARD_TOKEN_ENV]: forwardToken, [PORT_CHECK_ENV]: gen.id === 0 && !gen.othersStarted ? '1' : '0', ...(secret === undefined ? {} : { [WORKERS_SECRET_ENV]: secret }) },
      stdio: ['ignore', 'inherit', 'inherit'],
      ipc: (message) => {
        if (isServingInfo(message)) {
          watch(message)
          worker.send(WATCHING_MESSAGE)
          return
        }
        if (message !== READY_MESSAGE)
          return
        gen.listening.add(index)
        if (!gen.othersStarted) {
          gen.othersStarted = true
          for (let other = 2; other <= options.count && !stopping && !gen.retired; other++)
            start(gen, other)
        }
        if (gen.candidate && gen.listening.size === options.count)
          gen.ready?.(true)
      },
    })
    gen.workers.set(index, worker)
    live.add(worker)
    void worker.exited.then((code) => {
      live.delete(worker)
      gen.workers.delete(index)
      if (stopping) {
        exitCode = Math.max(exitCode, code)
        return settle()
      }
      if (gen.retired)
        return
      // Starting it again would fail the same way. Exit code 0 is a stop signal that reached the worker before the primary, as Ctrl-C does.
      if (!gen.listening.has(index)) {
        if (gen.candidate)
          return abandon(gen)
        log(code === 0
          ? `prunelle start: worker ${index} stopped before it listened, so every worker is stopped`
          : `prunelle start: worker ${index} exited with code ${code} before it listened, so every worker is stopped: its error is above`)
        exitCode = code
        return stop()
      }
      gen.listening.delete(index)
      log(`prunelle start: worker ${index} exited with code ${code}; starting it again`)
      const timer = setTimeout(() => {
        timers.delete(timer)
        if (!stopping && !gen.retired)
          start(gen, index)
      }, options.restartDelayMs ?? RESTART_DELAY_MS)
      timers.add(timer)
    })
  }

  // A new generation that cannot listen is dropped, and the serving one stays.
  const abandon = (gen: Generation): void => {
    gen.retired = true
    for (const worker of gen.workers.values())
      worker.kill('SIGTERM')
    gen.ready?.(false)
  }

  const roll = async (): Promise<boolean> => {
    if (stopping)
      return false
    const next = generation(true)
    const ready = new Promise<boolean>(resolve => next.ready = resolve)
    start(next, 1)
    if (!await ready || stopping)
      return false
    const previous = serving
    next.candidate = false
    serving = next
    previous.retired = true
    // The old workers hand what they hold to the new ones, then stop as a SIGTERM does: the requests they accepted finish first.
    tell(previous, RETIRE_MESSAGE)
    return true
  }

  const listeners = SIGNALS.map(signal => [signal, () => stop(signal)] as const)
  for (const [signal, listener] of listeners)
    process.on(signal, listener)
  start(serving, 1)
  return { stop, exited, roll }
}
