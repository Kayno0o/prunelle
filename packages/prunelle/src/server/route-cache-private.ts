// Runtime tracking of private per-visitor request reads on cached routes so private HTML is never stored or shared.

import type { RequestConsent } from './consent'
import type { RequestContext } from './http'

function isPrivateHeaderName(name: string): boolean {
  const len = name.length
  if (len === 6)
    return name.toLowerCase() === 'cookie'
  if (len === 13)
    return name.toLowerCase() === 'authorization'
  return false
}

export interface PrivateReadTracker {
  readonly ctx: RequestContext
  readonly locals: RequestContext['locals']
  readonly consent: RequestContext['consent']
  readonly didReadPrivate: () => boolean
}

const urlDerivedLocals = new WeakMap<object, ReadonlySet<PropertyKey>>()

/** Records the `ctx.locals` keys plugin rewrites set (`locale` from `/fr/...`): a rewrite reads the URL, which keys the cache, so reading them later is not private. */
export function markUrlDerivedLocals(locals: object): void {
  urlDerivedLocals.set(locals, new Set(Reflect.ownKeys(locals)))
}

class TrackedHeaders {
  private readonly _inner: Headers
  private readonly _tracker: PrivateReadTrackerImpl

  constructor(inner: Headers, tracker: PrivateReadTrackerImpl) {
    this._inner = inner
    this._tracker = tracker
  }

  get(name: string): string | null {
    if (isPrivateHeaderName(String(name)))
      this._tracker.mark()
    return this._inner.get(name)
  }

  has(name: string): boolean {
    if (isPrivateHeaderName(String(name)))
      this._tracker.mark()
    return this._inner.has(name)
  }

  append(name: string, value: string): void {
    this._inner.append(name, value)
  }

  set(name: string, value: string): void {
    this._inner.set(name, value)
  }

  delete(name: string): void {
    this._inner.delete(name)
  }

  getSetCookie(): string[] {
    this._tracker.mark()
    return this._inner.getSetCookie()
  }

  entries(): HeadersIterator<[string, string]> {
    this._tracker.mark()
    return this._inner.entries()
  }

  keys(): HeadersIterator<string> {
    this._tracker.mark()
    return this._inner.keys()
  }

  values(): HeadersIterator<string> {
    this._tracker.mark()
    return this._inner.values()
  }

  forEach(callbackfn: (value: string, key: string, parent: Headers) => void, thisArg?: unknown): void {
    this._tracker.mark()
    this._inner.forEach(callbackfn, thisArg)
  }

  toJSON(): Record<string, string> {
    this._tracker.mark()
    return this._inner.toJSON() as Record<string, string>
  }

  get count(): number {
    return (this._inner as Headers & { count: number }).count
  }

  [Symbol.iterator](): HeadersIterator<[string, string]> {
    this._tracker.mark()
    return this._inner[Symbol.iterator]()
  }
}

class TrackedRequest {
  private readonly _inner: Request
  private readonly _tracker: PrivateReadTrackerImpl
  private _headers: Headers | undefined = undefined

  constructor(inner: Request, tracker: PrivateReadTrackerImpl) {
    this._inner = inner
    this._tracker = tracker
  }

  get headers(): Headers {
    return (this._headers ??= new TrackedHeaders(this._inner.headers, this._tracker) as unknown as Headers)
  }

  get method(): string { return this._inner.method }
  get url(): string { return this._inner.url }
  get cache(): RequestCache { return this._inner.cache }
  get credentials(): RequestCredentials { return this._inner.credentials }
  get destination(): RequestDestination { return this._inner.destination }
  get integrity(): string { return this._inner.integrity }
  get keepalive(): boolean { return this._inner.keepalive }
  get mode(): RequestMode { return this._inner.mode }
  get redirect(): RequestRedirect { return this._inner.redirect }
  get referrer(): string { return this._inner.referrer }
  get referrerPolicy(): ReferrerPolicy { return this._inner.referrerPolicy }
  get signal(): AbortSignal { return this._inner.signal }
  get body(): ReadableStream<Uint8Array<ArrayBuffer>> | null { return this._inner.body }
  get bodyUsed(): boolean { return this._inner.bodyUsed }

  clone(): Request { return this._inner.clone() }
  arrayBuffer(): Promise<ArrayBuffer> { return this._inner.arrayBuffer() }
  blob(): Promise<Blob> { return this._inner.blob() }
  bytes(): Promise<Uint8Array<ArrayBuffer>> { return this._inner.bytes() }
  formData(): Promise<FormData> { return this._inner.formData() }
  json(): Promise<unknown> { return this._inner.json() }
  text(): Promise<string> { return this._inner.text() }
}

class TrackedConsent implements RequestConsent {
  private readonly _inner: RequestConsent
  private readonly _tracker: PrivateReadTrackerImpl

  constructor(inner: RequestConsent, tracker: PrivateReadTrackerImpl) {
    this._inner = inner
    this._tracker = tracker
  }

  get decided(): boolean {
    this._tracker.mark()
    return this._inner.decided
  }

  get decidedAt(): Date | undefined {
    this._tracker.mark()
    return this._inner.decidedAt
  }

  get categories(): readonly string[] {
    this._tracker.mark()
    return this._inner.categories
  }

  get labels(): Readonly<Record<string, string>> {
    this._tracker.mark()
    return this._inner.labels
  }

  get endpoint(): string {
    this._tracker.mark()
    return this._inner.endpoint
  }

  get lang(): string {
    this._tracker.mark()
    return this._inner.lang
  }

  has(category: string): boolean {
    this._tracker.mark()
    return this._inner.has(category)
  }

  all(): Record<string, boolean> {
    this._tracker.mark()
    return this._inner.all()
  }
}

class TrackedRequestContext implements RequestContext {
  private readonly _inner: RequestContext
  private readonly _tracker: PrivateReadTrackerImpl
  private _request: Request | undefined = undefined

  constructor(inner: RequestContext, tracker: PrivateReadTrackerImpl) {
    this._inner = inner
    this._tracker = tracker
  }

  get url(): URL { return this._inner.url }
  set url(value: URL) { this._inner.url = value }
  get params(): Record<string, string> { return this._inner.params }
  set params(value: Record<string, string>) { this._inner.params = value }
  get requestId(): string { return this._inner.requestId }
  get region(): string | undefined { return this._inner.region }
  get input(): unknown { return this._inner.input }
  set input(value: unknown) { this._inner.input = value }
  get query(): unknown { return (this._inner as RequestContext & { query?: unknown }).query }
  set query(value: unknown) { (this._inner as RequestContext & { query?: unknown }).query = value }
  get json(): RequestContext['json'] { return this._inner.json }
  get text(): RequestContext['text'] { return this._inner.text }
  get redirect(): RequestContext['redirect'] { return this._inner.redirect }
  get deny(): RequestContext['deny'] { return this._inner.deny }
  get status(): RequestContext['status'] { return this._inner.status }

  get request(): Request {
    return (this._request ??= new TrackedRequest(this._inner.request, this._tracker) as unknown as Request)
  }

  set request(value: Request) {
    this._inner.request = value
    this._request = undefined
  }

  get cookies(): RequestContext['cookies'] {
    this._tracker.mark()
    return this._inner.cookies
  }

  get locals(): RequestContext['locals'] {
    return this._tracker.locals
  }

  get consent(): RequestContext['consent'] {
    this._tracker.mark()
    return this._tracker.consent
  }

  get ip(): string | undefined {
    this._tracker.mark()
    return this._inner.ip
  }

  set ip(value: string | undefined) {
    this._inner.ip = value
  }
}

class PrivateReadTrackerImpl implements PrivateReadTracker {
  private readonly _inner: RequestContext
  private _readPrivate = false
  private _ctx: RequestContext | undefined = undefined
  private _locals: RequestContext['locals'] | undefined = undefined
  private _consent: RequestContext['consent'] | undefined = undefined
  private _consentInit = false

  constructor(inner: RequestContext) {
    this._inner = inner
  }

  mark(): void {
    this._readPrivate = true
  }

  didReadPrivate(): boolean {
    return this._readPrivate
  }

  get ctx(): RequestContext {
    return (this._ctx ??= new TrackedRequestContext(this._inner, this))
  }

  get locals(): RequestContext['locals'] {
    if (this._locals === undefined) {
      const fromUrl = urlDerivedLocals.get(this._inner.locals)
      const tracker = this
      this._locals = new Proxy(this._inner.locals, {
        get(target, prop, receiver) {
          if (fromUrl?.has(prop) !== true)
            tracker.mark()
          return Reflect.get(target, prop, receiver)
        },
        has(target, prop) {
          if (fromUrl?.has(prop) !== true)
            tracker.mark()
          return Reflect.has(target, prop)
        },
        ownKeys(target) {
          tracker.mark()
          return Reflect.ownKeys(target)
        },
      })
    }
    return this._locals
  }

  get consent(): RequestContext['consent'] {
    if (!this._consentInit) {
      this._consentInit = true
      const raw = this._inner.consent
      this._consent = raw !== undefined ? new TrackedConsent(raw, this) : raw
    }
    return this._consent!
  }
}

/** Tracks runtime reads of per-visitor request data on a cached route so private HTML is never stored or shared. */
export function trackPrivateReads(ctx: RequestContext): PrivateReadTracker {
  return new PrivateReadTrackerImpl(ctx)
}
