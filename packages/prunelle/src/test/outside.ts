// What a `testApp` controls outside the app: the clock it reads, and the answers to the requests it sends out. Each app has its own, found through the async scope its boot and requests run in.

import { AsyncLocalStorage } from 'node:async_hooks'

export interface TestClock {
  /** Sets the time `Date.now()` and `new Date()` give the app, its plugins and the test, until `dispose()`. */
  set: (time: Date | number | string) => void
  /** Moves the clock `ms` forward from where it stands. */
  advance: (ms: number) => void
}

export type StubAnswer = Response | ((request: Request) => Response | Promise<Response>)

interface Guard {
  stubs: Array<{ matches: (url: URL) => boolean, answer: StubAnswer }>
  unanswered: string[]
  errors: string[]
}

interface ClockState {
  fixed: number | undefined
}

interface Scope {
  guard: Guard
  clock: ClockState
}

const scopes = new AsyncLocalStorage<Scope>()

const RealDate = Date
const movedClocks = new Set<ClockState>()
const realNow = RealDate.now
const scopedDate = new Proxy(RealDate, {
  construct: (target, args, newTarget) => Reflect.construct(target, args.length === 0 ? [currentTime()] : args, newTarget),
  apply: () => new RealDate(currentTime()).toString(),
})

// While installed, `constructor` of every date and of `Date.prototype` names the proxy, and the real `Date.now` reads the test clock, so a `Date` held from before the first `clock.set` still tells its time (its `new Date()` cannot).
function installDate(): void {
  globalThis.Date = scopedDate
  RealDate.now = currentTime
  RealDate.prototype.constructor = scopedDate
}

function uninstallDate(): void {
  globalThis.Date = RealDate
  RealDate.now = realNow
  RealDate.prototype.constructor = RealDate
}

/** The time of the app whose scope the caller runs in; outside any app, the clock moved last. */
function currentTime(): number {
  const state = scopes.getStore()?.clock ?? [...movedClocks].at(-1)
  return state?.fixed ?? RealDate.now()
}

function createClock(state: ClockState): { clock: TestClock, restore: () => void } {
  const set = (time: Date | number | string): void => {
    state.fixed = new RealDate(time).getTime()
    movedClocks.delete(state)
    movedClocks.add(state)
    if (globalThis.Date === RealDate)
      installDate()
  }
  return {
    clock: { set, advance: ms => set((state.fixed ?? RealDate.now()) + ms) },
    restore() {
      state.fixed = undefined
      movedClocks.delete(state)
      if (movedClocks.size === 0 && globalThis.Date === scopedDate)
        uninstallDate()
    },
  }
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]'])
const nativeFetch = globalThis.fetch
const guards = new Set<Guard>()
const patched = Object.assign(guardedFetch, { preconnect: nativeFetch.preconnect }) as typeof fetch

/** The guards a request counts on: its app's alone, or every live one for a caller outside any app. */
function guardsOf(): Guard[] {
  const own = scopes.getStore()?.guard
  return own !== undefined && guards.has(own) ? [own] : [...guards]
}

function stubFor(url: URL, among: Guard[]): StubAnswer | undefined {
  for (const guard of among.toReversed()) {
    const stub = guard.stubs.findLast(s => s.matches(url))
    if (stub !== undefined)
      return stub.answer
  }
  return undefined
}

async function guardedFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = guards.size === 0 ? null : URL.parse(input instanceof Request ? input.url : input)
  if (url === null)
    return nativeFetch(input, init)
  const among = guardsOf()
  const answer = stubFor(url, among)
  if (answer !== undefined)
    return answer instanceof Response ? answer.clone() : await answer(new Request(input, init))
  if (LOOPBACK.has(url.hostname) || !url.protocol.startsWith('http'))
    return nativeFetch(input, init)
  const sent = `${init?.method ?? (input instanceof Request ? input.method : 'GET')} ${url.href}`
  for (const guard of among) {
    guard.unanswered.push(sent)
    guard.errors.push(`fetch ${sent}: no app.stub() answers it`)
  }
  throw new Error(`prunelle: testApp: the app sent ${sent}, which no app.stub() answers: stub it, or send it to a loopback server of the test.`)
}

export interface AppOutside {
  clock: TestClock
  stub: (url: string | RegExp, answer: StubAnswer) => void
  /** Runs `fn`, and everything it starts, with this app's clock and stubs. */
  run: <T>(fn: () => T) => T
  /** Restores the clock and `fetch` once no other app needs them, and throws if a request went unanswered. */
  release: () => void
}

/** Refuses the requests the app sends outside the machine while the testApp lives, unless a stub answers them, and gives it a clock of its own; a test that replaced `fetch` with its own mock keeps it. */
export function appOutside(errors: string[]): AppOutside {
  const guard: Guard = { stubs: [], unanswered: [], errors }
  const scope: Scope = { guard, clock: { fixed: undefined } }
  const time = createClock(scope.clock)
  // Only the process's own fetch is wrapped: wrapping a mock that calls the fetch it replaced would call itself.
  if (globalThis.fetch === nativeFetch)
    globalThis.fetch = patched
  const guarding = globalThis.fetch === patched
  if (guarding)
    guards.add(guard)
  return {
    clock: time.clock,
    run: fn => scopes.run(scope, fn),
    stub(url, answer) {
      if (!guarding)
        throw new Error('prunelle: testApp: app.stub() cannot answer while the test has replaced globalThis.fetch with its own mock, which receives every request: answer from that mock, or drop it and stub here.')
      const target = typeof url === 'string' ? new URL(url) : undefined
      const matches = target !== undefined
        ? (sent: URL) => sent.origin === target.origin && sent.pathname === target.pathname
        : (sent: URL) => (url as RegExp).test(sent.href)
      guard.stubs.push({ matches, answer })
    },
    release() {
      time.restore()
      guards.delete(guard)
      if (guards.size === 0 && globalThis.fetch === patched)
        globalThis.fetch = nativeFetch
      if (guard.unanswered.length > 0)
        throw new Error(`prunelle: testApp: the app sent requests no app.stub() answered: ${guard.unanswered.join(', ')}.`)
    },
  }
}
