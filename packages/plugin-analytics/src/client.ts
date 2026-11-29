// Browser-safe first-party custom event helper for @prunellejs/analytics/client.
// Zero server/Node/Bun imports.

export type AnalyticsEventProps = Record<string, string | number | boolean>

export interface TrackEventOptions {
  /** First-party POST endpoint path (default: `'/_pru/analytics/event'`). */
  endpoint?: string | undefined
  /** Page URL or pathname to associate with the event (defaults to `location.href`). */
  url?: string | undefined
  /** Use `navigator.sendBeacon` when available (default: `false`, uses `fetch` with `keepalive: true`). */
  beacon?: boolean | undefined
}

const DEFAULT_EVENT_ENDPOINT = '/_pru/analytics/event'

/**
 * Sends a custom analytics event to Prunelle's first-party CSRF-protected endpoint.
 * Returns `true` when accepted (HTTP 2xx or queued via `sendBeacon`), `false` otherwise.
 */
export async function trackEvent(
  name: string,
  props?: AnalyticsEventProps,
  options?: TrackEventOptions,
): Promise<boolean> {
  const trimmed = name.trim()
  if (trimmed === '' || typeof window === 'undefined')
    return false

  const endpoint = options?.endpoint ?? DEFAULT_EVENT_ENDPOINT
  const url = options?.url ?? (typeof location !== 'undefined' ? location.href : '/')
  const body = JSON.stringify(props !== undefined ? { name: trimmed, url, props } : { name: trimmed, url })

  // A beacon the browser refuses (its queue is full, or the body over its quota) goes by fetch keepalive below.
  if (options?.beacon === true && typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
    let queued: boolean
    try {
      queued = navigator.sendBeacon(endpoint, new Blob([body], { type: 'application/json' }))
    }
    catch {
      queued = false
    }
    if (queued)
      return true
  }

  if (typeof fetch !== 'function')
    return false

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
      keepalive: true,
      credentials: 'same-origin',
    })
    return res.ok
  }
  catch {
    return false
  }
}
