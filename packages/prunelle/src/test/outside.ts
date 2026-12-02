// What a `testApp` controls outside the app: the clock it reads, and the answers to the requests it sends out.

import { setSystemTime } from 'bun:test'

export interface TestClock {
  /** Sets the time `Date.now()` and `new Date()` give the app, its plugins and the test, until `dispose()`. */
  set: (time: Date | number | string) => void
  /** Moves the clock `ms` forward from where it stands. */
  advance: (ms: number) => void
}

export function testClock(): { clock: TestClock, restore: () => void } {
  let moved = false
  const set = (time: Date | number | string): void => {
    moved = true
    setSystemTime(new Date(time))
  }
  return {
    clock: { set, advance: ms => set(Date.now() + ms) },
    restore() {
      if (moved)
        setSystemTime()
      moved = false
    },
  }
}

export type StubAnswer = Response | ((request: Request) => Response | Promise<Response>)

interface Guard {
  stubs: Array<{ matches: (url: URL) => boolean, answer: StubAnswer }>
  unanswered: string[]
  errors: string[]
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]'])
const nativeFetch = globalThis.fetch
const guards = new Set<Guard>()
const patched = Object.assign(guardedFetch, { preconnect: nativeFetch.preconnect }) as typeof fetch

function stubFor(url: URL): StubAnswer | undefined {
  for (const guard of [...guards].reverse()) {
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
  const answer = stubFor(url)
  if (answer !== undefined)
    return answer instanceof Response ? answer.clone() : await answer(new Request(input, init))
  if (LOOPBACK.has(url.hostname) || !url.protocol.startsWith('http'))
    return nativeFetch(input, init)
  const sent = `${init?.method ?? (input instanceof Request ? input.method : 'GET')} ${url.href}`
  for (const guard of guards) {
    guard.unanswered.push(sent)
    guard.errors.push(`fetch ${sent}: no app.stub() answers it`)
  }
  throw new Error(`prunelle: testApp: the app sent ${sent}, which no app.stub() answers: stub it, or send it to a loopback server of the test.`)
}

/** Refuses the requests the app sends outside the machine while the testApp lives, unless a stub answers them; a test that replaced `fetch` with its own mock keeps it. */
export function guardOutgoing(errors: string[]): { stub: (url: string | RegExp, answer: StubAnswer) => void, release: () => void } {
  const guard: Guard = { stubs: [], unanswered: [], errors }
  // Only the process's own fetch is wrapped: wrapping a mock that calls the fetch it replaced would call itself.
  if (globalThis.fetch === nativeFetch)
    globalThis.fetch = patched
  const guarding = globalThis.fetch === patched
  if (guarding)
    guards.add(guard)
  return {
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
      guards.delete(guard)
      if (guards.size === 0 && globalThis.fetch === patched)
        globalThis.fetch = nativeFetch
      if (guard.unanswered.length > 0)
        throw new Error(`prunelle: testApp: the app sent requests no app.stub() answered: ${guard.unanswered.join(', ')}.`)
    },
  }
}
